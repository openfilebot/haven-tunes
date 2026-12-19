import { useEffect, useRef } from 'react';
import type { ViewMode } from '../types';
import { useHaven } from '../state/HavenContext';
import { usePlayer } from '../state/PlayerContext';
import {
  CoverFlowIcon,
  GridViewIcon,
  ListViewIcon,
  LockIcon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PrevIcon,
  UnlockIcon,
  VolumeIcon,
} from './icons';

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

interface ToolbarProps {
  viewMode: ViewMode;
  setViewMode: (m: ViewMode) => void;
  search: string;
  setSearch: (q: string) => void;
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  winampMode?: boolean;
  onToggleWinamp?: () => void;
}

export function Toolbar({
  viewMode,
  setViewMode,
  search,
  setSearch,
  canBack,
  canForward,
  onBack,
  onForward,
  winampMode,
  onToggleWinamp,
}: ToolbarProps) {
  const haven = useHaven();
  const player = usePlayer();
  const searchRef = useRef<HTMLInputElement | null>(null);

  // '/' jumps to the library search (unless already typing somewhere).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || (t instanceof HTMLElement && t.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const item = player.currentItem;
  const pct = player.duration > 0 ? Math.min(100, (player.currentTime / player.duration) * 100) : 0;

  return (
    <header className="w2k-toolbar">
      <div className="w2k-tb-left">
        <div className="w2k-nav-group">
          <button className="w2k-btn w2k-nav-btn" disabled={!canBack} onClick={onBack} title="Back" aria-label="Back">
            ◀
          </button>
          <button className="w2k-btn w2k-nav-btn" disabled={!canForward} onClick={onForward} title="Forward" aria-label="Forward">
            ▶
          </button>
        </div>

        <div className="w2k-transport">
          <button className="w2k-round-btn" onClick={player.prev} title="Previous" aria-label="Previous track">
            <PrevIcon />
          </button>
          <button className="w2k-round-btn w2k-play-btn" onClick={player.togglePlay} title="Play / Pause" aria-label={player.isPlaying ? "Pause" : "Play"} aria-keyshortcuts="Space">
            {player.isPlaying ? <PauseIcon size={15} /> : <PlayIcon size={15} />}
          </button>
          <button className="w2k-round-btn" onClick={player.next} title="Next" aria-label="Next track">
            <NextIcon />
          </button>
        </div>

        <div className="w2k-volume" title={`Volume ${Math.round(player.volume * 100)}%`}>
          <VolumeIcon size={13} />
          <input
            type="range"
            aria-label="Volume"
            aria-valuetext={`${Math.round(player.volume * 100)} percent`}
            min={0}
            max={1}
            step={0.02}
            value={player.volume}
            onChange={(e) => player.setVolume(Number(e.target.value))}
          />
        </div>
      </div>

      {/* Classic Windows 2000-era backlit olive-green LCD display */}
      <div className="w2k-lcd">
        {player.isLoading ? (
          <div className="w2k-lcd-idle">
            <div className="w2k-lcd-title">OPENING…</div>
            <div className="w2k-lcd-sub">{player.loadStatus || 'Getting your file…'}</div>
          </div>
        ) : item ? (
          <>
            <div className="w2k-lcd-top">
              <span className="w2k-lcd-title">
                {item.encrypted ? (
                  haven.keyring[item.gate?.gateId || ''] ? (
                    <UnlockIcon size={10} style={{ marginRight: 4 }} />
                  ) : (
                    <LockIcon size={10} style={{ marginRight: 4 }} />
                  )
                ) : null}
                {item.title}
              </span>
              <div className={`w2k-eq ${player.isPlaying ? 'playing' : ''}`} aria-hidden>
                <span />
                <span />
                <span />
                <span />
                <span />
              </div>
            </div>
            <div className="w2k-lcd-sub">
              {item.artist} — {item.album}
              {item.demo ? ' [DEMO]' : item.encrypted ? ' [LOCKED FILE — UNLOCKED]' : ''}
            </div>
            <div className="w2k-lcd-scrub">
              <span className="w2k-lcd-time">{fmtTime(player.currentTime)}</span>
              <div
                className="w2k-lcd-track"
                role="slider"
                tabIndex={0}
                aria-label="Seek"
                aria-valuemin={0}
                aria-valuemax={Math.round(player.duration || 0)}
                aria-valuenow={Math.round(player.currentTime)}
                aria-valuetext={`${fmtTime(player.currentTime)} of ${fmtTime(player.duration)}`}
                onKeyDown={(e) => {
                  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                  e.preventDefault();
                  const step = e.key === 'ArrowRight' ? 5 : -5;
                  player.seek(Math.min(Math.max(0, player.currentTime + step), player.duration || 0));
                }}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const ratio = (e.clientX - rect.left) / rect.width;
                  player.seek(ratio * (player.duration || 1));
                }}
              >
                <div className="w2k-lcd-fill" style={{ width: `${pct}%` }} />
                <div className="w2k-lcd-diamond" style={{ left: `${pct}%` }} />
              </div>
              <span className="w2k-lcd-time">-{fmtTime(Math.max(0, player.duration - player.currentTime))}</span>
            </div>
          </>
        ) : (
          <div className="w2k-lcd-idle">
            <div className="w2k-lcd-title">MUSIC &amp; VIDEO</div>
            <div className="w2k-lcd-sub">
              {haven.scanning
                ? 'Looking for shared files…'
                : `${haven.liveItems.length} files · ${haven.daos.length} locked folders · Double-click to play`}
            </div>
          </div>
        )}
      </div>

      <div className="w2k-tb-right">
        <div className="w2k-view-seg" role="group" aria-label="View Mode">
          <button
            className={`w2k-seg-btn ${viewMode === 'list' ? 'active' : ''}`}
            onClick={() => setViewMode('list')}
            aria-label="List view"
            aria-pressed={viewMode === 'list'}
            title="List View"
          >
            <ListViewIcon />
          </button>
          <button
            className={`w2k-seg-btn ${viewMode === 'grid' ? 'active' : ''}`}
            onClick={() => setViewMode('grid')}
            aria-label="Grid view"
            aria-pressed={viewMode === 'grid'}
            title="Grid View"
          >
            <GridViewIcon />
          </button>
          <button
            className={`w2k-seg-btn ${viewMode === 'coverflow' ? 'active' : ''}`}
            onClick={() => setViewMode('coverflow')}
            aria-label="Cover flow view"
            aria-pressed={viewMode === 'coverflow'}
            title="Cover Flow"
          >
            <CoverFlowIcon />
          </button>
        </div>

        <div className="w2k-search-wrap">
          <input
            ref={searchRef}
            type="search"
            className="w2k-search"
            placeholder="Search library…  ( / )"
            aria-label="Search library"
            aria-keyshortcuts="/"
            enterKeyHint="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <button
          id="winamp-mode-toggle"
          className={`w2k-btn ${winampMode ? 'w2k-nav-btn' : ''}`}
          onClick={onToggleWinamp}
          aria-pressed={!!winampMode}
          title="Winamp mode"
        >🎛️ Winamp</button>
        <button
          className={`w2k-btn w2k-wallet-btn ${haven.wallet.connected ? 'connected' : ''}`}
          onClick={() => (haven.wallet.connected ? haven.disconnect() : void haven.connect())}
          title={haven.wallet.connected ? 'Click to disconnect wallet' : 'Connect wallet'}
        >
          {haven.wallet.connected
            ? `${haven.wallet.address!.slice(0, 6)}…${haven.wallet.address!.slice(-4)}`
            : 'Connect Wallet'}
        </button>
      </div>
    </header>
  );
}
