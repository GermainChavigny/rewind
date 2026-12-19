/**
 * YouTube channel player (IFrame API), ported from v1's PlayerManager:
 *
 * - A channel is a playlist. We resume at the saved video index and position.
 * - Each video also remembers its own position: when the playlist moves to a
 *   video we already started, we seek to where we left it.
 * - Progress is saved every 2.5 s while playing (unless the channel has
 *   `save_progress = false`, e.g. news: those always restart from the top).
 * - Unavailable videos (YouTube errors) are skipped. A video whose owner
 *   forbids embedding (error 150) gives no error at all when a playlist STARTS
 *   on it: the player just stays "cued". Such a start is detected and the
 *   playlist is loaded again from the next index.
 * - Self-healing: an embedded player left idle for hours goes stale (it then
 *   errors or shows a frozen picture). A player idle that long is rebuilt before
 *   use, and a channel that does not start in time (or only errors) gets a fresh
 *   player; if that fails too, `onBroken` lets the page reload itself.
 */

import { api, type Channel, type PlaylistProgress } from './api';
import { tvLog } from './log';

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    YT: any;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const SAVE_EVERY_MS = 2500;
const PLAYING = 1;
const ENDED = 0;
const PAUSED = 2;
const CUED = 5;

/** A channel must reach "playing" within this delay, or the player is rebuilt. */
const START_TIMEOUT_MS = 15_000;
/** A player that has not played for that long is rebuilt before use. */
const STALE_AFTER_MS = 3 * 60 * 60 * 1000;
/** That many errors in a row without anything playing: the player is broken, not the videos. */
const MAX_ERRORS_IN_A_ROW = 3;
/** Loading the IFrame API (script + player iframe) gives up after this delay. */
const API_TIMEOUT_MS = 20_000;
/** Still "cued" that long after loadPlaylist: the first video refused to start. */
const BLOCKED_START_MS = 4_000;
/** Next indexes tried when a playlist will not start (then the watchdog takes over). */
const MAX_START_SKIPS = 10;

let apiReady: Promise<void> | null = null;

/** The IFrame API script; a failed load (no network yet at boot) is retried next time. */
function loadApi(): Promise<void> {
  apiReady ??= new Promise<void>((resolve, reject) => {
    if (window.YT?.Player) return resolve();
    window.onYouTubeIframeAPIReady = () => resolve();
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => {
      tag.remove();
      reject(new Error('the YouTube IFrame API script did not load'));
    };
    document.head.appendChild(tag);
  }).catch((e: unknown) => {
    apiReady = null;
    throw e;
  });
  return apiReady;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what}: not ready after ${ms / 1000} s`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export interface YouTubeEvents {
  /** A video is unavailable (it is skipped). */
  onError: (code: number) => void;
  /** Paused by the user (not buffering, not ended). */
  onPausedChange: (paused: boolean) => void;
  /** Even a fresh player does not play: only reloading the page may help. */
  onBroken: (channel: Channel, reason: string) => void;
}

export class YouTubeChannel {
  private player: any = null;
  private ready: Promise<void>;
  private channel: Channel | null = null;
  private progress: PlaylistProgress = {};
  private currentVideo: string | null = null;
  private saveTimer: ReturnType<typeof setInterval> | null = null;
  private loadSeq = 0;
  private suspended = false;
  /** When the player last played (or was built): a long-idle player is rebuilt. */
  private lastActive = Date.now();
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private errorsInARow = 0;
  /** The current channel already got a fresh player (next failure: onBroken). */
  private rebuilt = false;
  /** Watches the start of a playlist for a video that refuses to start. */
  private startCheck: ReturnType<typeof setInterval> | null = null;
  private startIndex = 0;
  private startSkips = 0;

  /** `host` receives the player's iframe (and a new one when it is rebuilt). */
  constructor(
    private host: HTMLElement,
    private events: YouTubeEvents,
  ) {
    this.ready = this.build();
    this.ready.catch(() => {}); // reported when a channel needs it
  }

  private build(): Promise<void> {
    this.lastActive = Date.now();
    const ready = loadApi().then(
      () =>
        new Promise<void>((resolve) => {
          const element = document.createElement('div');
          this.host.replaceChildren(element);
          this.player = new window.YT.Player(element, {
            width: '100%',
            height: '100%',
            playerVars: {
              autoplay: 0,
              controls: 0, // driven by the remote only
              disablekb: 1,
              fs: 0,
              playsinline: 1,
              iv_load_policy: 3, // no annotations
              cc_load_policy: 0,
              rel: 0,
            },
            events: {
              onReady: () => resolve(),
              onStateChange: (e: any) => this.onState(e.data),
              onError: (e: any) => this.onPlayerError(e.data),
            },
          });
        }),
    );
    return withTimeout(ready, API_TIMEOUT_MS, 'YouTube player');
  }

  /** Throw the player away and build a new one (a fresh YouTube session). */
  private rebuild(reason: string): Promise<void> {
    tvLog('warning', `youtube: rebuilding the player (${reason})`);
    this.stopSaving();
    this.disarm();
    this.stopStartCheck();
    try {
      this.player?.destroy?.();
    } catch {
      /* a broken player may throw: it goes away anyway */
    }
    this.player = null;
    this.ready = this.build();
    this.ready.catch(() => {});
    return this.ready;
  }

  /** Tune to a channel: resume its playlist where we left it. */
  async play(channel: Channel): Promise<void> {
    if (channel.id !== this.channel?.id) this.rebuilt = false;
    return this.load(channel);
  }

  private async load(channel: Channel): Promise<void> {
    const seq = ++this.loadSeq;
    this.suspended = false;
    this.stopSaving();
    this.disarm();
    this.stopStartCheck();
    this.errorsInARow = 0;
    this.channel = channel;
    this.currentVideo = null;
    this.progress = channel.save_progress
      ? await api.progress(channel.playlist_id!).catch(() => ({}))
      : {};
    if (seq !== this.loadSeq) return;
    const idle = Date.now() - this.lastActive;
    if (idle > STALE_AFTER_MS) void this.rebuild(`idle for ${Math.round(idle / 60_000)} min`);
    try {
      await this.ready;
    } catch (e) {
      if (seq !== this.loadSeq) return;
      tvLog('error', `youtube: ${e instanceof Error ? e.message : String(e)}`);
      return this.recover('the player did not load');
    }
    if (seq !== this.loadSeq) return; // zapped again meanwhile
    // YouTube quirk (worked around in v1 too): loading a playlist while another
    // one plays can keep playing a video of the OLD playlist. Stop first.
    this.player.stopVideo();
    await new Promise((r) => setTimeout(r, 300));
    if (seq !== this.loadSeq) return;
    this.startSkips = 0;
    this.loadAt(seq, this.progress.video_index ?? 0, this.progress.position ?? 0);
  }

  /** Load the channel's playlist at `index` and watch it start. */
  private loadAt(seq: number, index: number, startSeconds: number): void {
    const channel = this.channel!;
    this.startIndex = index;
    this.player.loadPlaylist({
      listType: 'playlist',
      list: channel.playlist_id,
      index,
      startSeconds,
    });
    this.player.setPlaybackQuality?.('hd720');
    this.arm(`channel ${channel.id} did not start`);
    this.watchStart(seq);
  }

  /**
   * A playlist that starts on a video blocked from embedding stays "cued" and
   * fires no error: try the next index (no saved position: it is another video).
   */
  private watchStart(seq: number): void {
    this.stopStartCheck();
    let cuedFor = 0;
    this.startCheck = setInterval(() => {
      if (seq !== this.loadSeq || this.suspended) return this.stopStartCheck();
      const state: unknown = this.player?.getPlayerState?.();
      if (state !== CUED) {
        cuedFor = 0; // loading, buffering or playing: onState takes it from here
        return;
      }
      cuedFor += 1000;
      if (cuedFor < BLOCKED_START_MS) return;
      this.stopStartCheck();
      if (this.startSkips >= MAX_START_SKIPS) {
        tvLog('error', `youtube: channel ${this.channel?.id} would not start from ${MAX_START_SKIPS + 1} videos`);
        return; // the watchdog recovers
      }
      this.startSkips++;
      tvLog(
        'warning',
        `youtube: video at index ${this.startIndex} of channel ${this.channel?.id} would not start ` +
          '(blocked from embedding?), trying the next one',
      );
      this.loadAt(seq, this.startIndex + 1, 0);
    }, 1000);
  }

  private stopStartCheck(): void {
    if (this.startCheck) clearInterval(this.startCheck);
    this.startCheck = null;
  }

  /** Something went wrong with the current channel: a fresh player, then the page. */
  private recover(reason: string): void {
    const channel = this.channel;
    if (!channel || this.suspended) return;
    if (this.rebuilt) {
      tvLog('error', `youtube: ${reason}, even with a fresh player`);
      this.events.onBroken(channel, reason);
      return;
    }
    tvLog('warning', `youtube: ${reason}`);
    this.rebuilt = true;
    void this.rebuild(reason)
      .catch(() => {}) // load() reports it
      .then(() => {
        if (this.channel === channel && !this.suspended) return this.load(channel);
      });
  }

  /** Expect "playing" soon, or recover. */
  private arm(reason: string): void {
    this.disarm();
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      const state: unknown = this.player?.getPlayerState?.();
      this.recover(`${reason} within ${START_TIMEOUT_MS / 1000} s (player state ${String(state)})`);
    }, START_TIMEOUT_MS);
  }

  private disarm(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private onPlayerError(code: number): void {
    if (this.suspended) return;
    this.errorsInARow++;
    const video: string = this.player?.getVideoData?.().video_id ?? '?';
    tvLog('warning', `youtube: error ${code} on video ${video} (channel ${this.channel?.id ?? '?'})`);
    if (this.errorsInARow >= MAX_ERRORS_IN_A_ROW) {
      this.errorsInARow = 0;
      this.recover(`${MAX_ERRORS_IN_A_ROW} errors in a row (last: ${code})`);
    } else {
      this.events.onError(code);
    }
  }

  /** Pause and stop reacting (another source, e.g. a movie, takes over). */
  suspend(): void {
    this.disarm();
    this.stopStartCheck();
    this.suspended = true;
    this.pause();
    this.events.onPausedChange(false);
  }

  pause(): void {
    this.disarm();
    this.player?.pauseVideo?.();
  }

  resume(): void {
    this.suspended = false;
    this.player?.playVideo?.();
    if (this.channel) this.arm('play did not resume');
  }

  /** Playlist the player actually plays (debugging). */
  get playlistId(): string | null {
    return this.player?.getPlaylistId?.() ?? null;
  }

  /** Resume only when paused; otherwise (playing, loading, buffering) pause. */
  togglePlay(): void {
    if (this.player?.getPlayerState?.() === PAUSED) this.resume();
    else this.pause();
  }

  next(): void {
    this.player?.nextVideo?.();
  }

  previous(): void {
    this.player?.previousVideo?.();
  }

  seek(delta: number): void {
    if (!this.player?.getCurrentTime) return;
    this.player.seekTo(Math.max(0, this.player.getCurrentTime() + delta), true);
  }

  setVolume(volume: number): void {
    this.player?.setVolume?.(volume);
  }

  private onState(state: number): void {
    if (this.suspended) {
      if (state === PLAYING) this.pause();
      return;
    }
    if (state === PLAYING || state === PAUSED) {
      this.events.onPausedChange(state === PAUSED);
      this.disarm();
    }
    if (state === PLAYING) {
      this.stopStartCheck();
      this.lastActive = Date.now();
      this.errorsInARow = 0;
      this.rebuilt = false;
      this.player.unloadModule?.('captions');
      const videoId: string | undefined = this.player.getVideoData?.().video_id;
      if (!this.belongsToChannel(videoId)) {
        // Still a video of the previous channel: force the requested playlist.
        this.player.playVideoAt(this.startIndex);
        return;
      }
      if (videoId && videoId !== this.currentVideo) {
        // First play of the playlist already starts at the saved position.
        const first = this.currentVideo === null;
        this.currentVideo = videoId;
        const saved = this.progress.videos?.[videoId];
        if (!first && saved && saved > 0) this.player.seekTo(saved, true);
      }
      this.startSaving();
    } else if (state === ENDED) {
      this.player.playVideo();
    } else {
      this.stopSaving();
    }
  }

  /** False when the playing video is not in the requested playlist (yet). */
  private belongsToChannel(videoId: string | undefined): boolean {
    const list: string[] | null = this.player?.getPlaylist?.() ?? null;
    if (!videoId || !list?.length) return true; // unknown yet: don't fight the player
    return list.includes(videoId) && this.player.getPlaylistId?.() === this.channel?.playlist_id;
  }

  private startSaving(): void {
    if (this.saveTimer || !this.channel?.save_progress) return;
    this.saveTimer = setInterval(() => this.save(), SAVE_EVERY_MS);
  }

  private stopSaving(): void {
    if (this.saveTimer) clearInterval(this.saveTimer);
    this.saveTimer = null;
  }

  private save(): void {
    const ch = this.channel;
    const videoId: string | undefined = this.player?.getVideoData?.().video_id;
    if (!ch?.playlist_id || !videoId || !this.belongsToChannel(videoId)) return;
    const position = this.player.getCurrentTime();
    const index = this.player.getPlaylistIndex();
    this.progress.videos = { ...this.progress.videos, [videoId]: position };
    api
      .saveProgress(ch.playlist_id, { video_id: videoId, video_index: Math.max(0, index), position })
      .catch(() => {});
  }
}
