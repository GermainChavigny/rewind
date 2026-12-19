import httpx

from rewind.config import Config, ConfigStore
from rewind.db import Database
from tests.conftest import sample_config


def test_modules_hidden_when_not_configured(make_client):
    client = make_client()
    states = {m["id"]: m["configured"] for m in client.get("/api/modules").json()}
    assert states == {
        "channels": False, "alarm": True, "power": False, "weather": False, "library": True,
    }  # fmt: skip
    # The alarm works with its chime alone; without chime nor channel it is hidden.
    assert client.get("/api/alarm").status_code == 200
    assert client.get("/api/weather").status_code == 404
    assert client.post("/api/tv/power", json={"on": True}).status_code == 404
    cfg = Config()
    cfg.alarm.chime = "none"
    assert make_client(cfg).get("/api/alarm").status_code == 404


def test_channels_numbered(make_client):
    client = make_client(sample_config())
    chans = client.get("/api/channels").json()
    assert [(c["number"], c["id"]) for c in chans] == [(1, "news"), (2, "wake-up"), (3, "movies")]


def test_progress(make_client):
    client = make_client(sample_config())
    assert client.get("/api/progress/PL1").json() == {}
    r = client.put(
        "/api/progress/PL1", json={"video_id": "abc", "video_index": 2, "position": 12.5}
    )
    assert r.status_code == 200
    p = client.get("/api/progress/PL1").json()
    assert p["video_id"] == "abc" and p["videos"] == {"abc": 12.5}
    # An empty or partial payload can never overwrite saved progress.
    assert client.put("/api/progress/PL1", json={}).status_code == 422
    assert client.get("/api/progress/PL1").json()["video_id"] == "abc"


def test_state_persists(make_client):
    client = make_client()
    assert client.get("/api/state").json() == {"darkness": 0.0, "volume": 100.0}
    client.patch("/api/state", json={"darkness": 0.85})
    assert client.get("/api/state").json()["darkness"] == 0.85
    assert client.patch("/api/state", json={"darkness": 2}).status_code == 422


def test_alarm(make_client):
    client = make_client(sample_config())
    assert client.get("/api/alarm").json() == {"time": "08:00", "enabled": False}
    assert client.put("/api/alarm", json={"time": "07:30", "enabled": True}).status_code == 200
    assert client.get("/api/alarm").json() == {"time": "07:30", "enabled": True}
    assert client.put("/api/alarm", json={"time": "25:00", "enabled": True}).status_code == 422


def test_fake_power(make_client):
    cfg = Config()
    cfg.power.provider = "fake"
    client = make_client(cfg)
    assert client.post("/api/tv/power", json={"on": False}).json() == {"on": False}
    assert client.get("/api/tv/power").json() == {"on": False}


def test_shelly_power(make_client, web):
    cfg = Config()
    cfg.power.provider = "shelly"
    cfg.power.shelly_host = "192.168.1.19"
    web.routes["http://192.168.1.19/rpc/Switch.Set"] = httpx.Response(200, json={"was_on": True})
    web.routes["http://192.168.1.19/rpc/Switch.GetStatus"] = httpx.Response(
        200, json={"output": True}
    )
    client = make_client(cfg)
    assert client.post("/api/tv/power", json={"on": False}).json() == {"on": False}
    assert web.calls[-1].url.params["on"] == "false"
    assert client.get("/api/tv/power").json() == {"on": True}


def test_shelly_unreachable(make_client):
    cfg = Config()
    cfg.power.provider = "shelly"
    cfg.power.shelly_host = "10.0.0.1"
    client = make_client(cfg)
    assert client.post("/api/tv/power", json={"on": True}).status_code == 504


def _forecast():
    from datetime import UTC, datetime, timedelta

    start = datetime.now(UTC).replace(minute=0, second=0, microsecond=0) - timedelta(hours=30)
    times = [(start + timedelta(hours=i)).strftime("%Y-%m-%dT%H:00") for i in range(72)]
    return {
        "utc_offset_seconds": 0,
        "hourly": {"time": times, "weather_code": [3] * 72, "temperature_2m": [12.4] * 72},
        "daily": {
            "weather_code": [61, 71],
            "temperature_2m_max": [16.6, 4.4],
            "temperature_2m_min": [8.2, -1.2],
        },
    }


def test_weather(make_client, web):
    cfg = Config()
    cfg.weather.latitude, cfg.weather.longitude, cfg.weather.location_name = 48.85, 2.35, "Paris"
    web.routes["https://api.open-meteo.com/"] = httpx.Response(200, json=_forecast())
    client = make_client(cfg)
    w = client.get("/api/weather").json()
    assert w["location"] == "Paris" and w["code"] == 3
    # Which periods depends on the time of day (see test_weather_shows_what_is_coming).
    today = {"offset": 0, "code": 61, "hi": 17, "lo": 8}
    tomorrow = {"offset": 1, "code": 71, "hi": 4, "lo": -1}
    assert w["day"] == (tomorrow if w["day"]["offset"] else today)
    assert len(w["periods"]) == 3
    client.get("/api/weather")
    assert len(web.calls) == 1  # cached


def test_library_and_playback(make_client, paths):
    client = make_client()
    db = Database(paths.data / "rewind.db")
    db.upsert_media(
        {"id": "heat-1995", "kind": "movie", "title": "Heat", "status": "ready",
         "file": "heat-1995.mp4", "duration": 1000}
    )  # fmt: skip
    assert [m["id"] for m in client.get("/api/library").json()] == ["heat-1995"]
    item = client.patch("/api/library/heat-1995/playback", json={"position": 500}).json()
    assert item["position"] == 500 and not item["watched"] and item["last_played_at"]
    item = client.patch("/api/library/heat-1995/playback", json={"position": 950}).json()
    assert item["watched"]  # ≥ 92%
    assert client.patch("/api/library/nope/playback", json={"position": 1}).status_code == 404


def test_media_range_and_traversal(make_client, paths):
    client = make_client()
    (paths.media / "clip.mp4").write_bytes(bytes(range(256)) * 4)
    r = client.get("/media/clip.mp4", headers={"Range": "bytes=10-19"})
    assert r.status_code == 206 and r.content == bytes(range(10, 20))
    assert r.headers["content-type"] == "video/mp4"
    assert client.get("/media/..%2F..%2Fv2conf%2Fconfig.toml").status_code in (400, 404)
    assert client.get("/media/../rewind.db").status_code in (400, 404)


def test_admin_config_masks_and_pin(make_client, paths):
    cfg = sample_config()
    cfg.tmdb.api_key = "secret-key"
    client = make_client(cfg)
    shown = client.get("/api/admin/config").json()
    assert shown["tmdb"]["api_key"] == "********"
    shown["weather"]["latitude"] = 48.0
    shown["admin"]["pin"] = "1234"
    assert client.put("/api/admin/config", json=shown).status_code == 200
    stored = ConfigStore(paths.config / "config.toml").get()
    assert stored.tmdb.api_key == "secret-key" and stored.weather.latitude == 48.0
    # PIN is now required.
    assert client.get("/api/admin/config").status_code == 401
    assert client.get("/api/admin/config", headers={"X-Rewind-Pin": "1234"}).status_code == 200
    bad = client.put(
        "/api/admin/config", json={"channels": "nope"}, headers={"X-Rewind-Pin": "1234"}
    )
    assert bad.status_code == 422


def test_ui_settings(make_client):
    ui = make_client(sample_config()).get("/api/ui").json()
    assert ui["language"] == "en" and ui["keymap"]["tv_power"] == ["AudioVolumeMute"]
    assert ui["alarm"]["step_minutes"] == 10
    assert "admin" not in ui and "tmdb" not in ui
    assert ui["first_run"] is True


def test_serves_frontend(make_client, paths, tmp_path, monkeypatch):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<title>REWIND</title>")
    monkeypatch.setenv("REWIND_FRONTEND_DIR", str(dist))
    client = make_client()
    assert "REWIND" in client.get("/").text
    assert client.get("/api/health").json()["status"] == "ok"


def test_weather_shows_what_is_coming():
    from datetime import datetime

    from rewind.weather import upcoming_periods

    def at(h, m=0):
        got = upcoming_periods(datetime(2026, 11, 12, h, m))
        return " ".join(f"{p[:3]}{d}@{t:%d-%H}" for p, d, t in got)

    assert at(7) == "mor0@12-09 aft0@12-15 eve0@12-21"
    assert at(10, 30) == "mor0@12-11 aft0@12-15 eve0@12-21"  # under way: the coming hour
    assert at(14) == "aft0@12-15 eve0@12-21 mor1@13-09"
    assert at(20) == "eve0@12-21 mor1@13-09 aft1@13-15"
    assert at(23, 10) == "eve0@12-23 mor1@13-09 aft1@13-15"
    assert at(2) == "mor0@12-09 aft0@12-15 eve0@12-21"


def test_tv_log(make_client, caplog):
    client = make_client()
    with caplog.at_level("INFO", logger="rewind.tv"):
        res = client.post("/api/log", json={"level": "warning", "message": "yt stuck"})
    assert res.status_code == 200
    assert ("rewind.tv", 30, "yt stuck") in caplog.record_tuples
    assert client.post("/api/log", json={"level": "debug", "message": "x"}).status_code == 422
