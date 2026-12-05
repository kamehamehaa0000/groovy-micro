import { useState, useEffect, useRef } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  searchApi,
  type GlobalSearchResponse,
  type SearchSongItem,
} from '../../lib/search.api'
import { usePlayerStore } from '../../stores/player.store'
import type { PlayerTrack } from '../../types/player'
import { PlayIconSVG, PauseIconSVG, LockIconSVG } from '../Icons'
import { ProceduralCover } from '../common/ProceduralCover'
import { H3 } from '../ui/typography'

interface GlobalSearchModalProps {
  isOpen: boolean
  onClose: () => void
}

type SearchCategory =
  'all' | 'songs' | 'albums' | 'artists' | 'playlists' | 'users'

function formatDuration(totalSeconds: number) {
  const mins = Math.floor(totalSeconds / 60)
  const secs = totalSeconds % 60
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

export function GlobalSearchModal({ isOpen, onClose }: GlobalSearchModalProps) {
  const navigate = useNavigate()
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [activeCategory, setActiveCategory] = useState<SearchCategory>('all')
  const [results, setResults] = useState<GlobalSearchResponse | null>(null)
  const [isSearching, setIsSearching] = useState(false)
  const [queuedSongId, setQueuedSongId] = useState<string | null>(null)

  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const playbackStatus = usePlayerStore((s) => s.playbackStatus)
  const playTrack = usePlayerStore((s) => s.playTrack)
  const togglePlay = usePlayerStore((s) => s.togglePlay)
  const addToQueue = usePlayerStore((s) => s.addToQueue)

  // Focus input on open
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => {
        inputRef.current?.focus()
      }, 50)
    } else {
      setQuery('')
      setResults(null)
    }
  }, [isOpen])

  // Handle ESC to close
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isOpen) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  // Debounced live search
  useEffect(() => {
    if (!query.trim()) {
      setResults(null)
      setIsSearching(false)
      return
    }

    setIsSearching(true)
    const timer = setTimeout(async () => {
      try {
        const res = await searchApi.search(query, 6, activeCategory)
        setResults(res)
      } catch (err) {
        console.warn('[GlobalSearch] Search failed:', err)
      } finally {
        setIsSearching(false)
      }
    }, 150)

    return () => clearTimeout(timer)
  }, [query, activeCategory])

  // Play a song from search results
  const handlePlaySong = (
    song: SearchSongItem,
    allSongs: SearchSongItem[],
    index: number,
  ) => {
    const isThisPlaying = currentTrack?.id === song.id
    if (isThisPlaying) {
      togglePlay()
      return
    }

    const playerTrackList: PlayerTrack[] = allSongs.map((t) => ({
      id: t.id,
      title: t.title,
      artistId: t.artistId,
      artistName: t.artistName,
      artistSlug: t.artistSlug,
      albumId: t.albumId || '',
      albumTitle: t.albumTitle || '',
      coverImageUrl: t.coverImageUrl,
      durationSeconds: t.durationSeconds,
      audioUrl: t.audioUrl,
      isExplicit: t.isExplicit,
    }))

    playTrack(
      playerTrackList[index],
      playerTrackList,
      index,
      `search:${query}`,
      `Search: "${query}"`,
    )
  }

  if (!isOpen) return null

  const hasAnyResults =
    results &&
    (results.songs.length > 0 ||
      results.albums.length > 0 ||
      results.artists.length > 0 ||
      results.playlists.length > 0 ||
      results.users.length > 0)

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-16 sm:pt-24 px-4 bg-background/80 backdrop-blur-md animate-fade-in select-none">
      {/* Click backdrop to close */}
      <div className="fixed inset-0" onClick={onClose} />

      {/* Modal Container */}
      <div className="relative w-full rounded-md max-w-3xl border border-border bg-card shadow-2xl overflow-hidden flex flex-col max-h-[80vh] z-10">
        {/* Header Search Input */}
        <div className="flex items-center px-4 sm:px-6 py-4 border-b border-border bg-card gap-3">
          {/* Search Lens SVG */}
          <svg
            className="w-4 h-4 text-muted-foreground shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>

          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && query.trim()) {
                onClose()
                navigate({
                  to: '/search',
                  search: { q: query.trim(), type: activeCategory },
                })
              }
            }}
            placeholder="Search tracks, artists, albums, playlists, or listeners..."
            className="w-full bg-transparent border-none text-foreground text-body sm:text-title placeholder:text-muted-foreground/60 focus:outline-hidden font-sans"
          />

          {isSearching && (
            <div className="w-4 h-4 rounded-full border-2 border-muted-foreground/30 border-t-foreground animate-spin shrink-0" />
          )}

          {query && !isSearching && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="text-muted-foreground hover:text-foreground text-caption font-mono px-1.5 py-0.5 border border-border hover:border-foreground transition-colors cursor-pointer"
            >
              Clear
            </button>
          )}

          <div className="hidden sm:flex items-center gap-1 font-eyebrow text-eyebrow uppercase tracking-wider text-muted-foreground/80 border border-border px-2 py-1 bg-background shrink-0">
            <span>ESC</span>
          </div>
        </div>

        {/* Filter Categories Bar */}
        <div className="flex items-center gap-1.5 px-4 sm:px-6 py-2.5 border-b border-border/60 bg-background/50 overflow-x-auto text-caption font-eyebrow uppercase tracking-wider">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'songs', label: 'Tracks' },
              { id: 'artists', label: 'Artists' },
              { id: 'albums', label: 'Albums' },
              { id: 'playlists', label: 'Playlists' },
              { id: 'users', label: 'Community' },
            ] as const
          ).map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setActiveCategory(cat.id)}
              className={`px-3 py-1 rounded-full border transition-all cursor-pointer font-eyebrow text-eyebrow uppercase tracking-wider whitespace-nowrap ${
                activeCategory === cat.id
                  ? 'bg-foreground text-background border-foreground font-semibold shadow-xs'
                  : 'bg-card text-muted-foreground border-border hover:text-foreground hover:border-foreground/50'
              }`}
            >
              {cat.label}
            </button>
          ))}
        </div>

        {/* Results Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
          {/* 1. Initial Empty Search State */}
          {!query.trim() && (
            <div className="py-12 text-center">
              <div className="text-2xl text-foreground mb-2 font-medium">
                What do you want to play?
              </div>
              <p className="font-sans text-caption text-muted-foreground max-w-sm mx-auto leading-relaxed">
                Discover new releases from verified musicians, curated public
                playlists, or find fellow music enthusiasts in the Groovy
                community.
              </p>
            </div>
          )}

          {/* 2. No Results Found State */}
          {query.trim() && !isSearching && !hasAnyResults && (
            <div className="py-12 text-center">
              <div className="text-heading text-foreground mb-2 font-medium">
                No results found for "{query}"
              </div>
              <p className="font-sans text-caption text-muted-foreground max-w-sm mx-auto">
                Please double check your spelling or search by an artist name,
                song title, or curator.
              </p>
            </div>
          )}

          {/* 3. Render Results */}
          {hasAnyResults && (
            <div className="space-y-8">
              {/* TOP RESULT CARD */}
              {results.topResult && activeCategory === 'all' && (
                <div>
                  <h4 className="font-eyebrow text-eyebrow uppercase tracking-widest text-primary mb-3">
                    Top Result
                  </h4>
                  <div className="border border-border bg-background p-4 sm:p-5 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 group hover:border-foreground transition-colors">
                    {/* Top Result: Artist */}
                    {results.topResult.type === 'artist' && (
                      <div
                        className="flex items-center gap-4 cursor-pointer flex-1 min-w-0"
                        onClick={() => {
                          onClose()
                          navigate({
                            to: '/artists/$idOrSlug',
                            params: {
                              idOrSlug: (results.topResult!.item as any).slug,
                            },
                          })
                        }}
                      >
                        <div className="w-16 h-16 rounded-full bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {(results.topResult.item as any).avatarUrl ? (
                            <img
                              src={(results.topResult.item as any).avatarUrl}
                              alt={(results.topResult.item as any).stageName}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center font-serif italic text-heading text-foreground">
                              {(results.topResult.item as any).stageName[0]}
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-primary bg-primary/10 px-2 py-0.5 rounded-full inline-block mb-1">
                            Artist
                          </span>
                          <H3 className="text-title font-semibold tracking-tight text-foreground sm:text-lg truncate group-hover:text-primary transition-colors">
                            {(results.topResult.item as any).stageName}
                          </H3>
                          <p className="font-mono text-eyebrow text-muted-foreground">
                            {(
                              results.topResult.item as any
                            ).monthlyListeners.toLocaleString()}{' '}
                            monthly listeners
                          </p>
                        </div>
                      </div>
                    )}

                    {/* Top Result: Song */}
                    {results.topResult.type === 'song' && (
                      <div className="flex items-center gap-4 flex-1 min-w-0">
                        <div className="w-16 h-16 bg-secondary/20 border border-border shrink-0 overflow-hidden relative">
                          {(results.topResult.item as any).coverImageUrl ? (
                            <img
                              src={
                                (results.topResult.item as any).coverImageUrl
                              }
                              alt={(results.topResult.item as any).title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <ProceduralCover
                              size="md"
                              title={(results.topResult.item as any).title}
                              artistName={
                                (results.topResult.item as any).artistName
                              }
                              className="w-full h-full rounded-none"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                            <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-success bg-success-soft px-2 py-0.5 rounded-full inline-block">
                              Track
                            </span>
                            {(results.topResult.item as any).isPersonal && (
                              <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-indigo-500 bg-indigo-500/10 border border-indigo-500/20 px-1.5 py-0.2 rounded-full font-semibold">
                                Personal Collection
                              </span>
                            )}
                          </div>
                          <H3 className="text-title font-semibold tracking-tight text-foreground sm:text-lg truncate">
                            {(results.topResult.item as any).title}
                          </H3>
                          <Link
                            to="/artists/$idOrSlug"
                            params={{
                              idOrSlug: (results.topResult.item as any)
                                .artistSlug,
                            }}
                            onClick={onClose}
                            className="font-sans text-caption text-muted-foreground hover:text-primary transition-colors truncate block"
                          >
                            {(results.topResult.item as any).artistName}
                          </Link>
                        </div>
                      </div>
                    )}

                    {/* Top Result: Album */}
                    {results.topResult.type === 'album' && (
                      <div
                        className="flex items-center gap-4 cursor-pointer flex-1 min-w-0"
                        onClick={() => {
                          onClose()
                          navigate({
                            to: '/albums/$idOrSlug',
                            params: {
                              idOrSlug: (results.topResult!.item as any).slug,
                            },
                          })
                        }}
                      >
                        <div className="w-16 h-16 bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {(results.topResult.item as any).coverImageUrl ? (
                            <img
                              src={
                                (results.topResult.item as any).coverImageUrl
                              }
                              alt={(results.topResult.item as any).title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <ProceduralCover
                              size="md"
                              title={(results.topResult.item as any).title}
                              artistName={
                                (results.topResult.item as any).artistName
                              }
                              className="w-full h-full rounded-none"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                            <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-info bg-info-soft px-2 py-0.5 rounded-full inline-block">
                              {(results.topResult.item as any).albumType ||
                                'Album'}
                            </span>
                            {(results.topResult.item as any).isPersonal && (
                              <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-indigo-500 bg-indigo-500/10 border border-indigo-500/20 px-1.5 py-0.2 rounded-full font-semibold">
                                Personal Collection
                              </span>
                            )}
                          </div>
                          <H3 className="text-title font-semibold tracking-tight text-foreground sm:text-lg truncate group-hover:text-primary transition-colors">
                            {(results.topResult.item as any).title}
                          </H3>
                          <p className="font-sans text-caption text-muted-foreground truncate">
                            {(results.topResult.item as any).artistName}
                          </p>
                        </div>
                      </div>
                    )}

                    {/* Top Result: Playlist */}
                    {results.topResult.type === 'playlist' && (
                      <div
                        className="flex items-center gap-4 cursor-pointer flex-1 min-w-0"
                        onClick={() => {
                          onClose()
                          navigate({
                            to: '/playlists/$id',
                            params: { id: (results.topResult!.item as any).id },
                          })
                        }}
                      >
                        <div className="w-16 h-16 bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {(results.topResult.item as any).coverImageUrl ? (
                            <img
                              src={
                                (results.topResult.item as any).coverImageUrl
                              }
                              alt={(results.topResult.item as any).title}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center font-serif italic text-heading text-muted-foreground">
                              ♫
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-warning bg-warning-soft px-2 py-0.5 rounded-full inline-block mb-1">
                            Playlist
                          </span>
                          <H3 className="text-title font-semibold tracking-tight text-foreground sm:text-lg truncate group-hover:text-primary transition-colors">
                            {(results.topResult.item as any).title}
                          </H3>
                          <p className="font-mono text-eyebrow text-muted-foreground">
                            By {(results.topResult.item as any).ownerName} •{' '}
                            {(results.topResult.item as any).tracksCount} tracks
                          </p>
                        </div>
                      </div>
                    )}

                    {/* Top Result: User */}
                    {results.topResult.type === 'user' && (
                      <div
                        className="flex items-center gap-4 cursor-pointer flex-1 min-w-0"
                        onClick={() => {
                          onClose()
                          navigate({
                            to: '/users/$id',
                            params: { id: (results.topResult!.item as any).id },
                          })
                        }}
                      >
                        <div className="w-16 h-16 rounded-full bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {(results.topResult.item as any).avatarUrl ? (
                            <img
                              src={(results.topResult.item as any).avatarUrl}
                              alt={(results.topResult.item as any).displayName}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center font-serif italic text-heading text-foreground">
                              {(results.topResult.item as any).displayName[0]}
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-secondary/80 bg-secondary/20 px-2 py-0.5 rounded-full inline-block mb-1">
                            {(results.topResult.item as any).role}
                          </span>
                          <H3 className="text-title font-semibold tracking-tight text-foreground sm:text-lg truncate group-hover:text-primary transition-colors">
                            {(results.topResult.item as any).displayName}
                          </H3>
                        </div>
                      </div>
                    )}

                    {/* Quick 1-Click Action for Songs */}
                    {results.topResult.type === 'song' && (
                      <button
                        type="button"
                        onClick={() =>
                          handlePlaySong(
                            results.topResult!.item as SearchSongItem,
                            results.songs,
                            0,
                          )
                        }
                        className="shrink-0 w-11 h-11 rounded-full bg-foreground text-background hover:bg-foreground/80 flex items-center justify-center transition-transform hover:scale-105 cursor-pointer shadow-md"
                        title="Play"
                      >
                        <PlayIconSVG className="w-4 h-4 ml-0.5" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* SONGS RESULTS */}
              {results.songs.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-3 border-b border-border pb-1.5">
                    <h4 className="font-eyebrow text-eyebrow uppercase tracking-widest text-muted-foreground">
                      Tracks ({results.songs.length})
                    </h4>
                  </div>

                  <div className="border border-border bg-card divide-y divide-border shadow-xs">
                    {results.songs.map((song, idx) => {
                      const isPlaying =
                        currentTrack?.id === song.id &&
                        playbackStatus === 'playing'

                      return (
                        <div
                          key={song.id}
                          className="flex items-center justify-between p-3 hover:bg-muted transition-colors group"
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1 pr-3">
                            <button
                              type="button"
                              onClick={() =>
                                handlePlaySong(song, results.songs, idx)
                              }
                              className="w-7 h-7 rounded-full border border-border flex items-center justify-center font-mono text-caption text-muted-foreground hover:border-foreground hover:text-foreground transition-colors shrink-0 cursor-pointer bg-background"
                            >
                              {isPlaying ? (
                                <PauseIconSVG className="w-3 h-3" />
                              ) : (
                                <PlayIconSVG className="w-3 h-3 ml-0.5" />
                              )}
                            </button>

                            <div className="w-9 h-9 bg-secondary/20 border border-border shrink-0 overflow-hidden">
                              {song.coverImageUrl ? (
                                <img
                                  src={song.coverImageUrl}
                                  alt={song.title}
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <ProceduralCover
                                  size="sm"
                                  title={song.title}
                                  artistName={song.artistName}
                                  className="w-full h-full rounded-none text-eyebrow"
                                />
                              )}
                            </div>

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-sans text-body font-semibold text-foreground truncate">
                                  {song.title}
                                </span>
                                {song.isPersonal && (
                                  <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-indigo-500 bg-indigo-500/10 border border-indigo-500/20 px-1.5 py-0.2 rounded-control font-semibold leading-none">
                                    Personal Collection
                                  </span>
                                )}
                                {song.isExplicit && (
                                  <span className="font-eyebrow text-eyebrow uppercase border border-border px-1 py-0.2 rounded-control text-muted-foreground leading-none">
                                    E
                                  </span>
                                )}
                              </div>
                              <Link
                                to="/artists/$idOrSlug"
                                params={{ idOrSlug: song.artistSlug }}
                                onClick={onClose}
                                className="font-sans text-caption text-muted-foreground hover:text-primary transition-colors truncate block"
                              >
                                {song.artistName}
                              </Link>
                            </div>
                          </div>

                          <div className="flex items-center gap-3 shrink-0">
                            <span className="font-mono text-caption text-muted-foreground">
                              {formatDuration(song.durationSeconds)}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                addToQueue({
                                  id: song.id,
                                  title: song.title,
                                  artistId: song.artistId,
                                  artistName: song.artistName,
                                  artistSlug: song.artistSlug,
                                  albumId: song.albumId || '',
                                  albumTitle: song.albumTitle || '',
                                  coverImageUrl: song.coverImageUrl,
                                  durationSeconds: song.durationSeconds,
                                  audioUrl: song.audioUrl,
                                  isExplicit: song.isExplicit,
                                })
                                setQueuedSongId(song.id)
                                setTimeout(() => {
                                  setQueuedSongId((prev) =>
                                    prev === song.id ? null : prev,
                                  )
                                }, 1500)
                              }}
                              className="w-7 h-7 flex items-center justify-center rounded-control border border-border bg-background hover:border-foreground text-muted-foreground hover:text-foreground transition-all cursor-pointer group/q shadow-raised hover:bg-muted active:scale-95 shrink-0"
                              title="Add to queue"
                              aria-label="Add to queue"
                            >
                              {queuedSongId === song.id ? (
                                <span className="text-success font-mono text-caption font-bold animate-in zoom-in-75 duration-150">
                                  ✓
                                </span>
                              ) : (
                                <svg
                                  viewBox="0 0 24 24"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  className="w-3.5 h-3.5 group-hover/q:scale-110 transition-transform"
                                >
                                  <line x1="8" y1="6" x2="21" y2="6" />
                                  <line x1="8" y1="12" x2="21" y2="12" />
                                  <line x1="8" y1="18" x2="16" y2="18" />
                                  <line
                                    x1="3"
                                    y1="6"
                                    x2="3.01"
                                    y2="6"
                                    strokeWidth="2.5"
                                  />
                                  <line
                                    x1="3"
                                    y1="12"
                                    x2="3.01"
                                    y2="12"
                                    strokeWidth="2.5"
                                  />
                                  <line
                                    x1="3"
                                    y1="18"
                                    x2="3.01"
                                    y2="18"
                                    strokeWidth="2.5"
                                  />
                                  <line
                                    x1="19"
                                    y1="15"
                                    x2="19"
                                    y2="21"
                                    strokeWidth="2"
                                  />
                                  <line
                                    x1="16"
                                    y1="18"
                                    x2="22"
                                    y2="18"
                                    strokeWidth="2"
                                  />
                                </svg>
                              )}
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* ARTISTS RESULTS */}
              {results.artists.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-3 border-b border-border pb-1.5">
                    <h4 className="font-eyebrow text-eyebrow uppercase tracking-widest text-muted-foreground">
                      Artists ({results.artists.length})
                    </h4>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {results.artists.map((artist) => (
                       <Link
                        key={artist.id}
                        to="/artists/$idOrSlug"
                        params={{ idOrSlug: artist.slug }}
                        onClick={onClose}
                        className="border border-border bg-card p-3 shadow-raised hover:border-foreground transition-all group flex items-center gap-3"
                      >
                        <div className="w-11 h-11 rounded-full bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {artist.avatarUrl ? (
                            <img
                              src={artist.avatarUrl}
                              alt={artist.stageName}
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center font-serif italic text-body text-foreground">
                              {artist.stageName[0]}
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <h4 className="font-sans text-body font-semibold text-foreground truncate group-hover:text-primary transition-colors">
                            {artist.stageName}
                          </h4>
                          <span className="font-mono text-eyebrow text-muted-foreground block">
                            {artist.monthlyListeners.toLocaleString()} listeners
                          </span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {/* ALBUMS RESULTS */}
              {results.albums.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-3 border-b border-border pb-1.5">
                    <h4 className="font-eyebrow text-eyebrow uppercase tracking-widest text-muted-foreground">
                      Albums ({results.albums.length})
                    </h4>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {results.albums.map((album) => (
                      <Link
                        key={album.id}
                        to="/albums/$idOrSlug"
                        params={{ idOrSlug: album.slug }}
                        onClick={onClose}
                        className="border border-border bg-card p-3 shadow-raised hover:border-foreground transition-all group flex items-center gap-3"
                      >
                        <div className="w-12 h-12 bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {album.coverImageUrl ? (
                            <img
                              src={album.coverImageUrl}
                              alt={album.title}
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            />
                          ) : (
                            <ProceduralCover
                              size="sm"
                              title={album.title}
                              artistName={album.artistName}
                              className="w-full h-full rounded-none text-eyebrow"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <h4 className="font-sans text-body font-semibold text-foreground truncate group-hover:text-primary transition-colors">
                              {album.title}
                            </h4>
                            {album.isPersonal && (
                              <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-indigo-500 bg-indigo-500/10 border border-indigo-500/20 px-1.5 py-0.2 rounded-control font-semibold leading-none">
                                Personal Collection
                              </span>
                            )}
                          </div>
                          <span className="font-sans text-caption text-muted-foreground truncate block">
                            {album.artistName}
                          </span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {/* PLAYLISTS RESULTS */}
              {results.playlists.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-3 border-b border-border pb-1.5">
                    <h4 className="font-eyebrow text-eyebrow uppercase tracking-widest text-muted-foreground">
                      Playlists ({results.playlists.length})
                    </h4>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {results.playlists.map((playlist) => (
                      <Link
                        key={playlist.id}
                        to="/playlists/$id"
                        params={{ id: playlist.id }}
                        onClick={onClose}
                        className="border border-border bg-card p-3 shadow-raised hover:border-foreground transition-all group flex items-center gap-3"
                      >
                        <div className="w-12 h-12 bg-secondary/20 border border-border shrink-0 overflow-hidden">
                          {playlist.coverImageUrl ? (
                            <img
                              src={playlist.coverImageUrl}
                              alt={playlist.title}
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center font-serif italic text-caption text-muted-foreground">
                              ♫
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <h4 className="font-sans text-body font-semibold text-foreground truncate group-hover:text-primary transition-colors">
                            {playlist.title}
                          </h4>
                          <span className="font-mono text-eyebrow text-muted-foreground block truncate">
                            By {playlist.ownerName} • {playlist.tracksCount}{' '}
                            tracks
                          </span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}

              {/* COMMUNITY USERS RESULTS */}
              {results.users.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-3 border-b border-border pb-1.5">
                    <h4 className="font-eyebrow text-eyebrow uppercase tracking-widest text-muted-foreground">
                      Community Members ({results.users.length})
                    </h4>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    {results.users.map((user) => (
                      <Link
                        key={user.id}
                        to="/users/$id"
                        params={{ id: user.id }}
                        onClick={onClose}
                        className="border border-border bg-card p-3 shadow-raised hover:border-foreground transition-all group flex items-center gap-3"
                      >
                        <div className="w-10 h-10 rounded-full bg-secondary/20 border border-border shrink-0 overflow-hidden flex items-center justify-center font-mono text-caption font-semibold text-foreground">
                          {user.avatarUrl ? (
                            <img
                              src={user.avatarUrl}
                              alt={user.displayName}
                              className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            />
                          ) : (
                            user.displayName[0]?.toUpperCase() || 'U'
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <h4 className="font-semibold text-caption text-foreground truncate group-hover:text-primary transition-colors">
                              {user.displayName}
                            </h4>
                            {user.isPrivateAccount && (
                              <LockIconSVG className="w-2.5 h-2.5 text-muted-foreground shrink-0" />
                            )}
                          </div>
                          <span className="font-eyebrow text-eyebrow uppercase tracking-wider text-muted-foreground block">
                            {user.role}
                          </span>
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer info strip */}
        <div className="px-4 sm:px-6 py-2.5 border-t border-border bg-background/90 flex items-center justify-between font-eyebrow text-eyebrow uppercase tracking-wider text-muted-foreground/70">
          <button
            type="button"
            onClick={() => {
              onClose()
              navigate({
                to: '/search',
                search: { q: query.trim() || undefined, type: activeCategory },
              })
            }}
            className="text-foreground hover:text-primary transition-colors flex items-center gap-1 cursor-pointer font-semibold"
          >
            <span>Open Dedicated Search Page</span>
            <span aria-hidden="true">&rarr;</span>
          </button>
          <div className="flex items-center gap-2">
            <span>Navigation:</span>
            <kbd className="px-1.5 py-0.5 border border-border bg-card rounded-control">
              ESC
            </kbd>
            <span>Close</span>
          </div>
        </div>
      </div>
    </div>
  )
}
