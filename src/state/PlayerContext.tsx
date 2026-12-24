import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { MediaItem, RepeatMode } from '../types';
import { prepareMediaUrl, type PreparedMedia } from '../lib/aol';
import type { MediaElementLike } from 'haven-aol/stream-player';
import { RetroSynthEngine } from '../lib/synth';
import { plainToastError, useHaven } from './HavenContext';

interface PlayerContextValue {
  currentItem: MediaItem | null;
  queue: MediaItem[];
  isPlaying: boolean;
  isLoading: boolean;
  loadStatus: string | null;
  currentTime: number;
  duration: number;
  volume: number;
  shuffle: boolean;
  repeat: RepeatMode;
  activeVideoUrl: string | null;
  activeImageUrl: string | null;
  activeMediaUrl: string | null;
  theaterOpen: boolean;
  setTheaterOpen: (open: boolean) => void;
  playItem: (item: MediaItem, queue?: MediaItem[], opts?: { startPaused?: boolean; startAt?: number }) => Promise<void>;
  togglePlay: () => void;
  stop: () => void;
  next: () => void;
  prev: () => void;
  seek: (sec: number) => void;
  setVolume: (v: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  videoElRef: React.RefObject<HTMLVideoElement | null>;
  bindVideoElement: (el: HTMLVideoElement | null) => void;
  onVideoTimeUpdate: (time: number, dur: number) => void;
  onVideoPlayingChange: (playing: boolean) => void;
  onVideoEnded: () => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

export function PlayerProvider({ children }: { children: ReactNode }) {
  const haven = useHaven();
  const [currentItem, setCurrentItem] = useState<MediaItem | null>(null);
  const [queue, setQueue] = useState<MediaItem[]>([]);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [loadStatus, setLoadStatus] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  // Playback preferences persist across reloads (volume/shuffle/repeat are
  // set-once preferences, unlike the queue which resets with the session).
  const [volume, setVolumeState] = useState(() => {
    try {
      const raw = localStorage.getItem('haven-tunes:volume');
      const v = raw === null ? NaN : Number(raw);
      return Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.75;
    } catch {
      return 0.75;
    }
  });
  const [shuffle, setShuffle] = useState(() => {
    try {
      return localStorage.getItem('haven-tunes:shuffle') === '1';
    } catch {
      return false;
    }
  });
  const [repeat, setRepeat] = useState<RepeatMode>(() => {
    try {
      const saved = localStorage.getItem('haven-tunes:repeat');
      return saved === 'all' || saved === 'one' ? saved : 'off';
    } catch {
      return 'off';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('haven-tunes:volume', String(volume));
    } catch {
      // ignore unavailable storage
    }
  }, [volume]);
  useEffect(() => {
    try {
      localStorage.setItem('haven-tunes:shuffle', shuffle ? '1' : '0');
    } catch {
      // ignore unavailable storage
    }
  }, [shuffle]);
  useEffect(() => {
    try {
      localStorage.setItem('haven-tunes:repeat', repeat);
    } catch {
      // ignore unavailable storage
    }
  }, [repeat]);
  const [activeVideoUrl, setActiveVideoUrl] = useState<string | null>(null);
  const [activeImageUrl, setActiveImageUrl] = useState<string | null>(null);
  const [activeMediaUrl, setActiveMediaUrl] = useState<string | null>(null);
  const [theaterOpen, setTheaterOpen] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const synthRef = useRef<RetroSynthEngine | null>(null);
  const synthTimerRef = useRef<number | null>(null);
  const blobUrlCache = useRef<Map<string, PreparedMedia>>(new Map());
  const activePlaybackRef = useRef<PreparedMedia['playback']>(null);
  const sniffedMimeCache = useRef<Map<string, string>>(new Map());
  const nextRef = useRef<() => void>(() => {});
  // Playback sequencing: rapid track changes race each other's async
  // unlock/fetch/play — only the newest playItem may touch the elements.
  const playSeqRef = useRef(0);
  const demoTimeRef = useRef(0);

  useEffect(() => {
    const audio = new Audio();
    audio.volume = volume;
    audioRef.current = audio;
    synthRef.current = new RetroSynthEngine();
    return () => {
      audio.pause();
      synthRef.current?.stop();
      if (synthTimerRef.current) clearInterval(synthTimerRef.current);
      for (const entry of blobUrlCache.current.values()) entry.stop();
      activePlaybackRef.current?.stop();
      activePlaybackRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stopAll = useCallback(() => {
    audioRef.current?.pause();
    videoElRef.current?.pause();
    synthRef.current?.stop();
    if (synthTimerRef.current) {
      clearInterval(synthTimerRef.current);
      synthTimerRef.current = null;
    }
    setIsPlaying(false);
  }, []);

  const startDemoTimer = useCallback((dur: number) => {
    if (synthTimerRef.current) window.clearInterval(synthTimerRef.current);
    synthTimerRef.current = window.setInterval(() => {
      demoTimeRef.current += 0.5;
      if (demoTimeRef.current >= dur) {
        if (synthTimerRef.current) window.clearInterval(synthTimerRef.current);
        synthTimerRef.current = null;
        demoTimeRef.current = 0;
        setCurrentTime(0);
        nextRef.current();
      } else {
        setCurrentTime(demoTimeRef.current);
      }
    }, 500);
  }, []);

  const playItem = useCallback(
    async (item: MediaItem, nextQueue?: MediaItem[], opts?: { startPaused?: boolean; startAt?: number }) => {
      const seq = ++playSeqRef.current;
      const isCurrent = () => seq === playSeqRef.current;
      stopAll();
      setCurrentItem(item);
      if (nextQueue) setQueue(nextQueue);
      setCurrentTime(0);
      demoTimeRef.current = 0;
      setDuration(item.durationSec || 0);

      // Optional demo synth track (only when user explicitly enables demo tracks)
      if (item.demo && !item.mediaUrl) {
        setActiveVideoUrl(null);
        setActiveImageUrl(null);
        setActiveMediaUrl(null);
        setTheaterOpen(false);
        setDuration(item.durationSec || 180);
        synthRef.current?.configure(item.id);
        synthRef.current?.setVolume(volume);
        if (opts?.startPaused) {
          setIsPlaying(false);
          return;
        }
        synthRef.current?.start();
        setIsPlaying(true);
        haven.recordPlay(item.id);
        startDemoTimer(item.durationSec || 180);
        return;
      }

      // Real Haven Arkiv + Filecoin Synapse / IPFS media (audio, video, drip, image, file)
      setIsLoading(true);
      setLoadStatus(
        item.encrypted
          ? 'Checking your unlock…'
          : 'Fetching your file…',
      );
      try {
        let unlockedKey = item.gate ? haven.keyring[item.gate.gateId] : undefined;
        if (item.encrypted && item.gate && !unlockedKey) {
          setLoadStatus('Asking your wallet to unlock…');
          unlockedKey = (await haven.unlockGate(item.gate.gateId, item.epoch)) ?? undefined;
          if (!isCurrent()) return;
          if (!unlockedKey) return;
        }

        // A previous track's MSE handle must not keep pumping into a
        // detached element; cached blob entries stay alive for replay.
        if (activePlaybackRef.current?.streaming) {
          activePlaybackRef.current.stop();
          activePlaybackRef.current = null;
        }
        let prepared = blobUrlCache.current.get(item.id);
        let objectUrl = prepared?.objectUrl;
        let sniffedMimeType = sniffedMimeCache.current.get(item.id);
        if (!objectUrl) {
          setLoadStatus(
            item.encrypted
              ? 'Fetching Filecoin piece & decrypting AES-256-GCM…'
              : 'Buffering media stream…',
          );
          prepared = await prepareMediaUrl(item, haven.config, unlockedKey, { streaming: true });
          if (!isCurrent()) {
            prepared.stop();
            return;
          }
          objectUrl = prepared.objectUrl;
          sniffedMimeType = prepared.sniffedMimeType;
          if (sniffedMimeType) sniffedMimeCache.current.set(item.id, sniffedMimeType);
          // MSE handles are single-use (their MediaSource ends with the
          // pump); only whole-buffer / blob-fallback entries are cached.
          if (!prepared.playback?.streaming) blobUrlCache.current.set(item.id, prepared);
          // Bound the cache: blobs hold full decrypted bytes in memory.
          // Evict oldest-inserted (never the item just cached).
          while (blobUrlCache.current.size > 20) {
            let evicted = false;
            for (const key of blobUrlCache.current.keys()) {
              if (key === item.id) continue;
              const stale = blobUrlCache.current.get(key);
              if (stale) stale.stop();
              blobUrlCache.current.delete(key);
              sniffedMimeCache.current.delete(key);
              evicted = true;
              break;
            }
            if (!evicted) break;
          }
        }
        activePlaybackRef.current = prepared?.playback ?? null;
        if (prepared?.playback && videoElRef.current) prepared.playback.bindMedia(videoElRef.current as unknown as MediaElementLike);
        if (!isCurrent()) return;

        setActiveMediaUrl(objectUrl);

        // Sniffed presentation mime (unknown-mime records): lets a playable
        // file reach its player instead of the generic download branch.
        const mimeType = sniffedMimeType ?? item.mimeType;
        if (item.kind === 'image' || mimeType.startsWith('image/')) {
          setActiveVideoUrl(null);
          setActiveImageUrl(objectUrl);
          setTheaterOpen(true);
          setIsPlaying(false);
          haven.recordPlay(item.id);
        } else if (item.kind === 'video' || item.kind === 'drip' || mimeType.startsWith('video/')) {
          setActiveImageUrl(null);
          setActiveVideoUrl(objectUrl);
          setTheaterOpen(true);
          setIsPlaying(!opts?.startPaused);
          if (!opts?.startPaused) haven.recordPlay(item.id);
          window.setTimeout(() => {
            if (!isCurrent()) return;
            const vid = videoElRef.current;
            if (vid) {
              vid.volume = volume;
              if (opts?.startPaused) {
                vid.currentTime = opts.startAt ?? 0;
              } else {
                void vid.play().catch(() => {
                  if (isCurrent()) setIsPlaying(false);
                });
              }
            }
          }, 60);
        } else if (item.kind === 'audio' || mimeType.startsWith('audio/')) {
          setActiveVideoUrl(null);
          setActiveImageUrl(null);
          setTheaterOpen(false);
          const audio = audioRef.current;
          if (audio) {
            if (prepared?.playback) prepared.playback.bindMedia(audio as unknown as MediaElementLike);
            audio.src = objectUrl;
            audio.volume = volume;
            audio.ontimeupdate = () => setCurrentTime(audio.currentTime);
            audio.onloadedmetadata = () =>
              setDuration(Number.isFinite(audio.duration) ? audio.duration : item.durationSec || 0);
            audio.onended = () => {
              setIsPlaying(false);
              nextRef.current();
            };
            if (opts?.startPaused) {
              audio.currentTime = opts.startAt ?? 0;
              setCurrentTime(opts.startAt ?? 0);
              setIsPlaying(false);
            } else {
              await audio.play();
              if (!isCurrent()) return;
              setIsPlaying(true);
              haven.recordPlay(item.id);
            }
          }
        } else {
          // Generic file (PDF, ZIP, etc.) — offer download via toast & open in new tab.
          // A paused restore must never trigger that download.
          if (opts?.startPaused) {
            setIsPlaying(false);
            return;
          }
          setActiveVideoUrl(null);
          setActiveImageUrl(null);
          setTheaterOpen(false);
          haven.recordPlay(item.id);
          const a = document.createElement('a');
          a.href = objectUrl;
          a.download = item.title || 'haven-file';
          document.body.appendChild(a);
          a.click();
          a.remove();
          haven.showToast(`Downloaded "${item.title}" (${item.mimeType}).`, 'ok');
        }
      } catch (err) {
        if (!isCurrent()) return;
        haven.showToast(plainToastError(err, 'Playback failed'), 'err');
        setIsPlaying(false);
      } finally {
        if (isCurrent()) {
          setIsLoading(false);
          setLoadStatus(null);
        }
      }
    },
    [haven, startDemoTimer, stopAll, volume],
  );

  // VideoTheater's <video> ref callback: hand the mounted element to the
  // shared streaming player so unbuffered seeks restart decryption there.
  const bindVideoElement = useCallback((el: HTMLVideoElement | null) => {
    videoElRef.current = el;
    if (el) activePlaybackRef.current?.bindMedia(el as unknown as MediaElementLike);
  }, []);

  const togglePlay = useCallback(() => {
    if (!currentItem) {
      if (haven.allItems.length > 0) {
        void playItem(haven.allItems[0], haven.allItems);
      }
      return;
    }
    if (currentItem.demo && !currentItem.mediaUrl) {
      if (isPlaying) {
        synthRef.current?.stop();
        if (synthTimerRef.current) clearInterval(synthTimerRef.current);
        setIsPlaying(false);
      } else {
        synthRef.current?.start();
        setIsPlaying(true);
        demoTimeRef.current = currentTime;
        startDemoTimer(duration || currentItem.durationSec || 180);
      }
      return;
    }
    if (activeVideoUrl && videoElRef.current) {
      if (isPlaying) {
        videoElRef.current.pause();
        setIsPlaying(false);
      } else {
        // play() can reject (autoplay policy, interrupted load): don't
        // leave the UI claiming playback that never started.
        void videoElRef.current.play().catch(() => setIsPlaying(false));
        setIsPlaying(true);
      }
      return;
    }
    if (audioRef.current && audioRef.current.src) {
      if (isPlaying) {
        audioRef.current.pause();
        setIsPlaying(false);
      } else {
        void audioRef.current.play().catch(() => setIsPlaying(false));
        setIsPlaying(true);
      }
    }
  }, [activeVideoUrl, currentItem, currentTime, duration, haven.allItems, isPlaying, playItem, startDemoTimer]);

  /** True stop (vs pause): halt playback and rewind. Winamp's Stop button. */
  const stop = useCallback(() => {
    stopAll();
    if (audioRef.current) audioRef.current.currentTime = 0;
    if (videoElRef.current) videoElRef.current.currentTime = 0;
    demoTimeRef.current = 0;
    setCurrentTime(0);
  }, [stopAll]);

  // Repeat-one applies to natural track ends, not the Next button: pressing
  // Next while repeat-one is on must still skip to another track.
  const advance = useCallback(
    (fromEnded: boolean) => {
      if (queue.length === 0 || !currentItem) return;
      if (fromEnded && repeat === 'one') {
        void playItem(currentItem, queue);
        return;
      }
      const idx = queue.findIndex((x) => x.id === currentItem.id);
      let nextIdx = shuffle
        ? Math.floor(Math.random() * queue.length)
        : idx + 1 < queue.length
          ? idx + 1
          : repeat === 'all'
            ? 0
            : -1;
      // Shuffle must not immediately repeat the current track.
      if (shuffle && queue.length > 1 && nextIdx === idx) nextIdx = (idx + 1) % queue.length;
      if (nextIdx >= 0 && queue[nextIdx]) {
        void playItem(queue[nextIdx], queue);
      }
    },
    [currentItem, playItem, queue, repeat, shuffle],
  );

  const next = useCallback(() => advance(false), [advance]);

  useEffect(() => {
    nextRef.current = () => advance(true);
  }, [advance]);

  const seek = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(duration || 1, sec));
      setCurrentTime(clamped);
      // Demo tracks advance from demoTimeRef, not the element clock — a seek
      // that only sets state is overwritten on the next synth tick.
      if (currentItem?.demo) demoTimeRef.current = clamped;
      if (activeVideoUrl && videoElRef.current) {
        videoElRef.current.currentTime = clamped;
      } else if (audioRef.current && !currentItem?.demo) {
        audioRef.current.currentTime = clamped;
      }
    },
    [activeVideoUrl, currentItem?.demo, duration],
  );

  // Resume state: remember the paused track + position across reloads.
  // Written whenever paused (incl. seek-while-paused), flushed on pagehide;
  // demo synth tracks are excluded (their clock isn't element-based).
  const resumeRef = useRef<{ id: string; position: number } | null>(null);
  useEffect(() => {
    if (!currentItem || currentItem.demo || isPlaying) return;
    const entry = { id: currentItem.id, position: Math.floor(currentTime) };
    resumeRef.current = entry;
    try {
      localStorage.setItem('haven-tunes:resume:v1', JSON.stringify(entry));
    } catch {
      // ignore unavailable storage
    }
  }, [currentItem, isPlaying, currentTime]);
  useEffect(() => {
    const flush = () => {
      const entry = resumeRef.current;
      if (!entry) return;
      try {
        localStorage.setItem('haven-tunes:resume:v1', JSON.stringify(entry));
      } catch {
        // ignore unavailable storage
      }
    };
    window.addEventListener('pagehide', flush);
    return () => window.removeEventListener('pagehide', flush);
  }, []);

  // Restore once the library first loads: prepare the saved track paused at
  // its position (no autoplay, no play-count bump). Finished tracks
  // (position ≥95% of duration) are treated as done and skipped.
  const resumeRestoredRef = useRef(false);
  useEffect(() => {
    if (resumeRestoredRef.current || currentItem || haven.allItems.length === 0) return;
    let saved: { id?: unknown; position?: unknown } | null = null;
    try {
      const raw = localStorage.getItem('haven-tunes:resume:v1');
      saved = raw ? (JSON.parse(raw) as { id?: unknown; position?: unknown }) : null;
    } catch {
      return;
    }
    if (!saved || typeof saved.id !== 'string') return;
    const item = haven.allItems.find((i) => i.id === saved.id);
    if (!item || item.demo) return;
    const pos = typeof saved.position === 'number' && Number.isFinite(saved.position) && saved.position > 0 ? saved.position : 0;
    if (item.durationSec > 0 && pos >= item.durationSec * 0.95) return;
    resumeRestoredRef.current = true;
    void playItem(item, haven.allItems, { startPaused: true, startAt: pos });
  }, [haven.allItems, playItem, currentItem]);

  const prev = useCallback(() => {
    if (queue.length === 0 || !currentItem) return;
    if (currentTime > 4) {
      seek(0);
      return;
    }
    const idx = queue.findIndex((x) => x.id === currentItem.id);
    const prevIdx = idx > 0 ? idx - 1 : queue.length - 1;
    if (queue[prevIdx]) {
      void playItem(queue[prevIdx], queue);
    }
  }, [currentItem, currentTime, playItem, queue, seek]);

  // Media Session: lock-screen / OS media-key controls + now-playing info.
  // Embedded, the iframe's session surfaces in the browser's media UI just
  // like a top-level page; standalone it drives the phone lock screen.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!currentItem) {
      navigator.mediaSession.metadata = null;
      return;
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentItem.title,
        artist: currentItem.artist || currentItem.creator,
        album: currentItem.album || undefined,
        artwork: currentItem.thumbnailUrl ? [{ src: currentItem.thumbnailUrl }] : [],
      });
    } catch {
      // Artwork/metadata failures must never break playback.
    }
  }, [currentItem]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    } catch {
      // ignore unsupported states
    }
  }, [isPlaying, currentItem]);

  // Seek-bar position for lock-screen/OS media UI, throttled to 1s steps.
  const lastPositionSyncRef = useRef(-1);
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    if (!currentItem || !(duration > 0)) return;
    const pos = Math.floor(Math.min(currentTime, duration));
    if (pos === lastPositionSyncRef.current) return;
    lastPositionSyncRef.current = pos;
    try {
      navigator.mediaSession.setPositionState({ duration, playbackRate: 1, position: pos });
    } catch {
      // position state is decorative; never break playback for it
    }
  }, [currentItem, currentTime, duration]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const actions: Array<[MediaSessionAction, () => void]> = [
      ['play', () => { if (!isPlaying) togglePlay(); }],
      ['pause', () => { if (isPlaying) togglePlay(); }],
      ['previoustrack', () => prev()],
      ['nexttrack', () => next()],
      ['stop', () => stop()],
    ];
    for (const [action, handler] of actions) {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // action unsupported in this browser — skip it
      }
    }
    return () => {
      for (const [action] of actions) {
        try {
          ms.setActionHandler(action, null);
        } catch {
          // already gone
        }
      }
    };
  }, [togglePlay, prev, next, stop, isPlaying]);

  const setVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(1, v));
    setVolumeState(clamped);
    if (audioRef.current) audioRef.current.volume = clamped;
    if (videoElRef.current) videoElRef.current.volume = clamped;
    synthRef.current?.setVolume(clamped);
  }, []);

  const toggleShuffle = useCallback(() => setShuffle((s) => !s), []);
  const cycleRepeat = useCallback(
    () => setRepeat((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off')),
    [],
  );

  const onVideoTimeUpdate = useCallback((time: number, dur: number) => {
    setCurrentTime(time);
    if (Number.isFinite(dur) && dur > 0) setDuration(dur);
  }, []);

  const onVideoPlayingChange = useCallback((playing: boolean) => {
    setIsPlaying(playing);
  }, []);

  const onVideoEnded = useCallback(() => {
    setIsPlaying(false);
    nextRef.current();
  }, []);

  // Media keys: Space play/pause, ←/→ seek 10s, media transport keys.
  // Skipped while typing or when a button/key control has focus (Space would
  // otherwise both toggle playback and activate the focused control).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const t = e.target;
      if (
        t instanceof HTMLInputElement ||
        t instanceof HTMLTextAreaElement ||
        t instanceof HTMLSelectElement ||
        t instanceof HTMLButtonElement ||
        (t instanceof HTMLElement && t.isContentEditable)
      ) {
        return;
      }
      if (e.code === 'Space' && currentItem && !activeImageUrl) {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight' && currentItem && !activeImageUrl) {
        e.preventDefault();
        seek(Math.min(currentTime + 10, duration || currentTime + 10));
      } else if (e.key === 'ArrowLeft' && currentItem && !activeImageUrl) {
        e.preventDefault();
        seek(Math.max(currentTime - 10, 0));
      } else if (e.key === 'MediaPlayPause' && currentItem) {
        togglePlay();
      } else if (e.key === 'MediaTrackNext') {
        next();
      } else if (e.key === 'MediaTrackPrevious') {
        prev();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeImageUrl, currentItem, currentTime, duration, next, prev, seek, togglePlay]);

  return (
    <PlayerContext.Provider
      value={{
        currentItem,
        queue,
        isPlaying,
        isLoading,
        loadStatus,
        currentTime,
        duration,
        volume,
        shuffle,
        repeat,
        activeVideoUrl,
        activeImageUrl,
        activeMediaUrl,
        theaterOpen,
        setTheaterOpen,
        playItem,
        togglePlay,
        stop,
        next,
        prev,
        seek,
        setVolume,
        toggleShuffle,
        cycleRepeat,
        videoElRef,
        bindVideoElement,
        onVideoTimeUpdate,
        onVideoPlayingChange,
        onVideoEnded,
      }}
    >
      {children}
    </PlayerContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext);
  if (!ctx) throw new Error('usePlayer must be used within PlayerProvider');
  return ctx;
}
