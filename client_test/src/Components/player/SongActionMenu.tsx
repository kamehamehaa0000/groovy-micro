import { memo, useState, useRef, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from '@tanstack/react-router'
import { usePlayerStore } from '../../stores/player.store'
import { useJamStore } from '../../stores/jam.store'
import { useAuthStore } from '../../stores/auth.store'
import { useLikesStore } from '../../stores/likes.store'
import { useAuthModalStore } from '../../stores/auth-modal.store'
import { useAddToPlaylistModalStore } from '../../stores/add-to-playlist-modal.store'
import { navigateToArtist, useResolvedTrackCredits } from '../../lib/artist-resolver'
import type { PlayerTrack } from '../../types/player'
import { ProceduralCover } from '../common/ProceduralCover'
import { PlayIconSVG, HeartIconSVG, DiscIconSVG } from '../Icons'

export interface SongActionCustomItem {
  label: string
  icon?: React.ReactNode
  onClick: (track: PlayerTrack) => void
  danger?: boolean
}

export interface SongActionMenuProps {
  track: PlayerTrack
  buttonClassName?: string
  align?: 'left' | 'right'
  isLocked?: boolean
  isScheduled?: boolean
  hideLike?: boolean
  hideGoToArtist?: boolean
  hideGoToAlbum?: boolean
  hideAddToPlaylist?: boolean
  isPersonal?: boolean
  hideShare?: boolean
  onRemoveFromPlaylist?: (track: PlayerTrack) => void
  customActions?: SongActionCustomItem[]
  triggerIcon?: React.ReactNode
}

export const SongActionMenu = memo(function SongActionMenu({
  track,
  buttonClassName = 'p-2 sm:p-1.5 text-muted-foreground hover:text-foreground transition-colors cursor-pointer rounded-control flex items-center justify-center',
  align = 'right',
  isLocked: propIsLocked,
  isScheduled: propIsScheduled,
  hideLike = false,
  hideGoToArtist = false,
  hideGoToAlbum = false,
  hideAddToPlaylist = false,
  isPersonal: propIsPersonal,
  hideShare = false,
  onRemoveFromPlaylist,
  customActions,
  triggerIcon,
}: SongActionMenuProps) {
  const isPersonal = Boolean(
    propIsPersonal ||
    track.scope?.toUpperCase() === 'PERSONAL' ||
    (track as any).isPersonal
  )
  const shouldHideShare = Boolean(hideShare || isPersonal)
  const isScheduled = Boolean(
    propIsScheduled ||
    ((track as any).scheduledReleaseAt &&
      new Date((track as any).scheduledReleaseAt).getTime() > Date.now()),
  )
  const isLocked = Boolean(
    propIsLocked || track.isStreamable === false || isScheduled,
  )
  const shouldHideLike = Boolean(hideLike || isScheduled)
  const [isOpen, setIsOpen] = useState(false)
  const [dropdownPos, setDropdownPos] = useState<{
    top: number
    left: number
    openUp: boolean
  } | null>(null)
  const [toastMessage, setToastMessage] = useState<string | null>(null)

  // Mobile Snapping & Drag-to-Dismiss State
  const [sheetTranslateY, setSheetTranslateY] = useState(0)
  const [isDraggingSheet, setIsDraggingSheet] = useState(false)
  const [isClosing, setIsClosing] = useState(false)
  const sheetTouchStartRef = useRef<{ y: number; time: number } | null>(null)

  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const dropdownRef = useRef<HTMLDivElement | null>(null)
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const navigate = useNavigate()

  const playNext = usePlayerStore((s) => s.playNext)
  const addToQueue = usePlayerStore((s) => s.addToQueue)
  const playTrack = usePlayerStore((s) => s.playTrack)
  const setNowPlayingExpanded = usePlayerStore((s) => s.setNowPlayingExpanded)
  const activeJamRoom = useJamStore((s) => s.activeRoom)
  const addToJamQueue = useJamStore((s) => s.addToJamQueue)
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const likedSongIds = useLikesStore((s) => s.likedSongIds)
  const toggleSongLike = useLikesStore((s) => s.toggleSongLike)

  const isLiked = likedSongIds.has(track.id)
  const parsedCredits = useResolvedTrackCredits(track)

  // Measure and position dropdown relative to viewport
  const updatePosition = () => {
    if (!buttonRef.current) return
    const rect = buttonRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom
    const openUp = spaceBelow < 280 && rect.top > 280
    const menuWidth = 208 // 13rem = w-52
    let left = align === 'right' ? rect.right - menuWidth : rect.left
    left = Math.max(8, Math.min(left, window.innerWidth - menuWidth - 8))
    const top = openUp ? rect.top - 6 : rect.bottom + 6
    setDropdownPos({ top, left, openUp })
  }

  // Smooth dismiss handler with spring animation on mobile
  const handleCloseSheet = () => {
    setIsClosing(true)
    setTimeout(() => {
      setIsOpen(false)
      setIsClosing(false)
      setSheetTranslateY(0)
    }, 220)
  }

  // Mobile pull-down-to-dismiss gesture handling with snap physics
  const handleSheetTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return
    sheetTouchStartRef.current = { y: e.touches[0].clientY, time: Date.now() }
    setIsDraggingSheet(true)
  }

  const handleSheetTouchMove = (e: React.TouchEvent) => {
    if (!sheetTouchStartRef.current || e.touches.length !== 1) return
    const currentY = e.touches[0].clientY
    const deltaY = currentY - sheetTouchStartRef.current.y
    if (deltaY > 0) {
      setSheetTranslateY(deltaY)
      if (e.cancelable) e.preventDefault()
    } else {
      setSheetTranslateY(Math.max(-15, deltaY * 0.15))
    }
  }

  const handleSheetTouchEnd = () => {
    if (!sheetTouchStartRef.current) return
    const elapsed = Date.now() - sheetTouchStartRef.current.time
    const currentDeltaY = sheetTranslateY
    const velocity = currentDeltaY / Math.max(elapsed, 1)

    sheetTouchStartRef.current = null
    setIsDraggingSheet(false)

    // Snapping physics: Dismiss if dragged down > 80px or with downward flick velocity > 0.4
    if (currentDeltaY > 80 || (velocity > 0.4 && currentDeltaY > 25)) {
      setIsClosing(true)
      setTimeout(() => {
        setIsOpen(false)
        setIsClosing(false)
        setSheetTranslateY(0)
      }, 220)
    } else {
      setSheetTranslateY(0)
    }
  }

  // Body scroll lock on mobile when sheet is open
  useEffect(() => {
    if (!isOpen) return
    const isMobile = typeof window !== 'undefined' && window.innerWidth < 640
    if (!isMobile) return

    const originalOverflow = document.body.style.overflow
    const originalTouchAction = document.body.style.touchAction

    document.body.style.overflow = 'hidden'
    document.body.style.touchAction = 'none'

    return () => {
      document.body.style.overflow = originalOverflow
      document.body.style.touchAction = originalTouchAction
    }
  }, [isOpen])

  // Close dropdown on outside click or Escape key, and reposition on resize/scroll
  useEffect(() => {
    if (!isOpen) return

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        buttonRef.current &&
        !buttonRef.current.contains(target) &&
        dropdownRef.current &&
        !dropdownRef.current.contains(target) &&
        sheetRef.current &&
        !sheetRef.current.contains(target)
      ) {
        setIsOpen(false)
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false)
      }
    }

    const handleScrollOrResize = () => {
      // Reposition on desktop, or close if button scrolls off screen
      if (buttonRef.current) {
        const rect = buttonRef.current.getBoundingClientRect()
        if (rect.top < -50 || rect.bottom > window.innerHeight + 50) {
          setIsOpen(false)
        } else {
          updatePosition()
        }
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('scroll', handleScrollOrResize, true)
    window.addEventListener('resize', handleScrollOrResize)

    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('scroll', handleScrollOrResize, true)
      window.removeEventListener('resize', handleScrollOrResize)
    }
  }, [isOpen, align])

  const showToast = (msg: string) => {
    setToastMessage(msg)
    setTimeout(() => setToastMessage(null), 2200)
  }

  const handleToggle = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!isOpen) {
      updatePosition()
      setSheetTranslateY(0)
      setIsClosing(false)
      setIsOpen(true)
    } else {
      setIsOpen(false)
    }
  }

  const handlePlayNow = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isLocked) return
    setIsOpen(false)
    playTrack(track)
  }

  const handlePlayNext = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isLocked) return
    setIsOpen(false)
    playNext(track)
    showToast('Playing next in queue')
  }

  const handleAddToQueue = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (isLocked) return
    setIsOpen(false)
    addToQueue(track)
    showToast('Added to queue')
  }

  const handleAddToJam = (e: React.MouseEvent) => {
    e.stopPropagation()
    setIsOpen(false)
    addToJamQueue({
      id: track.id,
      title: track.title,
      artistId: track.artistId,
      artistName: track.artistName,
      artistSlug: track.artistSlug,
      albumId: track.albumId,
      albumTitle: track.albumTitle,
      albumSlug: track.albumSlug,
      duration: track.durationSeconds || 0,
      artworkUrl: track.coverImageUrl,
      audioUrl: track.audioUrl,
      hlsManifestUrl: track.hlsManifestUrl,
      rawAudioKey: track.rawAudioKey,
    })
    showToast('Added to Live Jam queue!')
  }

  const handleToggleLike = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!isAuthenticated) {
      useAuthModalStore.getState().openAuthModal({
        category: 'Favorites & Library',
        subtitle: 'Library',
        title: 'Save to your library.',
        description:
          'Sign in or create an account to like tracks and build your library.',
      })
      setIsOpen(false)
      return
    }
    try {
      await toggleSongLike(track.id)
      showToast(isLiked ? 'Removed from Liked Songs' : 'Saved to Liked Songs')
    } catch {
      showToast('Failed to update like status')
    }
    setIsOpen(false)
  }

  const handleOpenPlaylistModal = (e: React.MouseEvent) => {
    e.stopPropagation()
    setIsOpen(false)
    useAddToPlaylistModalStore.getState().openModal(track)
  }

  const handleRemoveFromPlaylist = (e: React.MouseEvent) => {
    e.stopPropagation()
    setIsOpen(false)
    onRemoveFromPlaylist?.(track)
  }

  const handleGoToArtist = (
    e: React.MouseEvent,
    artistTarget?: { id?: string; slug?: string; name?: string }
  ) => {
    e.stopPropagation()
    setIsOpen(false)
    setNowPlayingExpanded(false)
    const artist = artistTarget || {
      id: track.artistId,
      slug: track.artistSlug,
      name: track.artistName,
    }
    navigateToArtist(
      {
        id: artist.id,
        slug: artist.slug,
        name: artist.name || track.artistName,
      },
      navigate,
      () => setNowPlayingExpanded(false)
    )
  }

  const handleGoToAlbum = (e: React.MouseEvent) => {
    e.stopPropagation()
    setIsOpen(false)
    setNowPlayingExpanded(false)
    const target = track.albumSlug || track.albumId
    if (target) {
      navigate({
        to: '/albums/$idOrSlug',
        params: { idOrSlug: target },
      })
    }
  }

  const handleShareTrack = (e: React.MouseEvent) => {
    e.stopPropagation()
    setIsOpen(false)
    if (typeof window !== 'undefined') {
      let shareUrl = window.location.href
      if (track.albumSlug || track.albumId) {
        shareUrl = `${window.location.origin}/albums/${track.albumSlug || track.albumId}`
      }
      navigator.clipboard.writeText(shareUrl)
      showToast('Track link copied to clipboard')
    }
  }

  const canUsePortal = typeof document !== 'undefined'

  return (
    <>
      {/* 3-Dots Trigger Button */}
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggle}
        aria-label="Track options"
        className={buttonClassName}
        title="More options"
      >
        {triggerIcon || (
          <svg viewBox="0 0 24 24" fill="currentColor" className="w-4 h-4">
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
          </svg>
        )}
      </button>

      {/* ==================== DESKTOP FLOATING DROPDOWN VIA PORTAL ==================== */}
      {isOpen &&
        dropdownPos &&
        canUsePortal &&
        createPortal(
          <div
            ref={dropdownRef}
            style={{
              position: 'fixed',
              top: dropdownPos.openUp ? undefined : `${dropdownPos.top}px`,
              bottom: dropdownPos.openUp
                ? `${window.innerHeight - dropdownPos.top}px`
                : undefined,
              left: `${dropdownPos.left}px`,
              zIndex: 99999,
            }}
            className="hidden sm:block w-52 border border-border bg-card shadow-2xl py-1 divide-y divide-border/40 rounded-control font-sans text-caption animate-in fade-in zoom-in-95 duration-100"
            onClick={(e) => e.stopPropagation()}
          >
            {!isLocked && (
              <div className="py-1">
                <button
                  type="button"
                  onClick={handlePlayNow}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer"
                >
                  <PlayIconSVG className="w-3.5 h-3.5 text-primary shrink-0" />
                  <span>Play Now</span>
                </button>
                <button
                  type="button"
                  onClick={handlePlayNext}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="w-3.5 h-3.5 text-muted-foreground shrink-0"
                  >
                    <polygon points="5 4 15 12 5 20 5 4" fill="currentColor" />
                    <line x1="19" y1="5" x2="19" y2="19" strokeWidth="2.5" />
                  </svg>
                  <span>Play Next</span>
                </button>
                <button
                  type="button"
                  onClick={handleAddToQueue}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="w-3.5 h-3.5 text-muted-foreground shrink-0"
                  >
                    <line x1="8" y1="6" x2="21" y2="6" />
                    <line x1="8" y1="12" x2="21" y2="12" />
                    <line x1="8" y1="18" x2="16" y2="18" />
                    <line x1="3" y1="6" x2="3.01" y2="6" strokeWidth="3" />
                    <line x1="3" y1="12" x2="3.01" y2="12" strokeWidth="3" />
                    <line x1="3" y1="18" x2="3.01" y2="18" strokeWidth="3" />
                  </svg>
                  <span>Add to Queue</span>
                </button>
                {activeJamRoom && !isPersonal && (
                  <button
                    type="button"
                    onClick={handleAddToJam}
                    className="w-full text-left px-3.5 py-2 hover:bg-success-soft flex items-center gap-2.5 text-success font-medium cursor-pointer"
                  >
                    <span className="text-sm shrink-0">🎧</span>
                    <span>Add to Jam Queue</span>
                  </button>
                )}
              </div>
            )}

            <div className="py-1">
              {!shouldHideLike && (
                <button
                  type="button"
                  onClick={handleToggleLike}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer"
                >
                  <HeartIconSVG
                    filled={isLiked}
                    className={`w-3.5 h-3.5 shrink-0 ${
                      isLiked
                        ? 'text-destructive fill-current'
                        : 'text-muted-foreground'
                    }`}
                  />
                  <span>
                    {isLiked ? 'Remove from Liked' : 'Save to Liked Songs'}
                  </span>
                </button>
              )}
              {!hideAddToPlaylist && (
                <button
                  type="button"
                  onClick={handleOpenPlaylistModal}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="w-3.5 h-3.5 text-muted-foreground shrink-0"
                  >
                    <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                  </svg>
                  <span>Add to Playlist...</span>
                </button>
              )}
              {onRemoveFromPlaylist && (
                <button
                  type="button"
                  onClick={handleRemoveFromPlaylist}
                  className="w-full text-left px-3.5 py-2 hover:bg-destructive/10 flex items-center gap-2.5 text-destructive cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="w-3.5 h-3.5 text-destructive shrink-0"
                  >
                    <polyline points="3 6 5 6 21 6" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                    <line x1="10" y1="11" x2="10" y2="17" />
                    <line x1="14" y1="11" x2="14" y2="17" />
                  </svg>
                  <span>Remove from Playlist</span>
                </button>
              )}
              {customActions?.map((act, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setIsOpen(false)
                    act.onClick(track)
                  }}
                  className={`w-full text-left px-3.5 py-2 flex items-center gap-2.5 cursor-pointer ${
                    act.danger
                      ? 'text-destructive hover:bg-destructive/10'
                      : 'text-foreground hover:bg-muted'
                  }`}
                >
                  {act.icon && (
                    <span className="w-3.5 h-3.5 shrink-0 flex items-center justify-center">
                      {act.icon}
                    </span>
                  )}
                  <span className="truncate">{act.label}</span>
                </button>
              ))}
            </div>

            <div className="py-1">
              {!hideGoToArtist && (
                <>
                  {(parsedCredits.primary.slug || parsedCredits.primary.id || track.artistSlug || track.artistId) && (
                    <button
                      type="button"
                      onClick={(e) =>
                        handleGoToArtist(e, {
                          id: parsedCredits.primary.id || track.artistId,
                          slug: parsedCredits.primary.slug || track.artistSlug,
                          name: parsedCredits.primary.name || track.artistName,
                        })
                      }
                      className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer truncate"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="w-3.5 h-3.5 text-muted-foreground shrink-0"
                      >
                        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                        <circle cx="12" cy="7" r="4" />
                      </svg>
                      <span className="truncate">
                        Go to Artist ({parsedCredits.primary.name})
                      </span>
                    </button>
                  )}

                  {parsedCredits.collaborators.map((collab, idx) => (
                    <button
                      key={collab.name + idx}
                      type="button"
                      onClick={(e) =>
                        handleGoToArtist(e, {
                          id: collab.id,
                          slug: collab.slug,
                          name: collab.name,
                        })
                      }
                      className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer truncate"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="w-3.5 h-3.5 text-muted-foreground shrink-0"
                      >
                        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                        <circle cx="9" cy="7" r="4" />
                        <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                      </svg>
                      <span className="truncate">
                        Go to {collab.role || 'Collaborator'} ({collab.name})
                      </span>
                    </button>
                  ))}
                </>
              )}
              {!hideGoToAlbum && (track.albumSlug || track.albumId) && (
                <button
                  type="button"
                  onClick={handleGoToAlbum}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer truncate"
                >
                  <DiscIconSVG className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                  <span className="truncate">Go to Release</span>
                </button>
              )}
              {!shouldHideShare && (
                <button
                  type="button"
                  onClick={handleShareTrack}
                  className="w-full text-left px-3.5 py-2 hover:bg-muted flex items-center gap-2.5 text-foreground cursor-pointer"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    className="w-3.5 h-3.5 text-muted-foreground shrink-0"
                  >
                    <circle cx="18" cy="5" r="3" />
                    <circle cx="6" cy="12" r="3" />
                    <circle cx="18" cy="19" r="3" />
                    <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                    <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                  </svg>
                  <span>Share Track</span>
                </button>
              )}
            </div>
          </div>,
          document.body,
        )}

      {/* ==================== MOBILE BOTTOM SHEET VIA PORTAL ==================== */}
      {isOpen &&
        canUsePortal &&
        createPortal(
          <div
            ref={sheetRef}
            style={{ zIndex: 999999 }}
            className="sm:hidden fixed inset-0 flex flex-col justify-end"
            role="dialog"
            aria-modal="true"
          >
            {/* Dimmed backdrop with dynamic drag-opacity */}
            <div
              className="fixed inset-0 bg-foreground/20 backdrop-blur-xs animate-in fade-in duration-200 cursor-pointer"
              style={{
                opacity: Math.max(0, 1 - sheetTranslateY / 260),
                transition: isDraggingSheet ? 'none' : 'opacity 0.2s ease-out',
                touchAction: 'none',
              }}
              onTouchMove={(e) => {
                e.preventDefault()
                e.stopPropagation()
              }}
              onClick={(e) => {
                e.stopPropagation()
                handleCloseSheet()
              }}
            />

            {/* Slide-up Sheet with real-time finger-following transform */}
            <div
              style={{
                transform: isClosing
                  ? 'translateY(100%)'
                  : `translateY(${sheetTranslateY}px)`,
                transition: isDraggingSheet
                  ? 'none'
                  : 'transform 0.25s cubic-bezier(0.32, 0.72, 0, 1)',
              }}
              className="relative z-10 w-full max-h-[85vh] bg-card border-t border-border shadow-2xl rounded-t-2xl flex flex-col overflow-hidden animate-in slide-in-from-bottom duration-200 pb-safe"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Grab indicator pill zone */}
              <div
                className="pt-3 pb-2 flex justify-center cursor-pointer select-none touch-none w-full"
                onTouchStart={handleSheetTouchStart}
                onTouchMove={handleSheetTouchMove}
                onTouchEnd={handleSheetTouchEnd}
                onTouchCancel={handleSheetTouchEnd}
                onClick={handleCloseSheet}
              >
                <div className="w-12 h-1.5 bg-muted-foreground/30 hover:bg-muted-foreground/50 rounded-full transition-colors" />
              </div>

              {/* Track context header (also draggable on mobile) */}
              <div
                className="px-5 py-3 flex items-center gap-3.5 border-b border-border/60 touch-none select-none"
                onTouchStart={handleSheetTouchStart}
                onTouchMove={handleSheetTouchMove}
                onTouchEnd={handleSheetTouchEnd}
                onTouchCancel={handleSheetTouchEnd}
              >
                <div className="w-12 h-12 bg-muted border border-border rounded-control overflow-hidden shrink-0">
                  {track.coverImageUrl ? (
                    <img
                      src={track.coverImageUrl}
                      alt={track.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ProceduralCover
                      size="sm"
                      title={track.title}
                      artistName={track.artistName}
                      className="w-full h-full text-xs"
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="font-sans font-semibold text-sm sm:text-base text-foreground truncate">
                    {track.title}
                  </p>
                  <p className="font-sans text-xs text-muted-foreground truncate">
                    {track.artistName || 'Unknown Artist'}
                  </p>
                </div>
              </div>

              {/* Action rows */}
              <div
                className="overflow-y-auto max-h-[55vh] py-1 divide-y divide-border/30 font-sans text-sm overscroll-contain"
                style={{ touchAction: 'pan-y' }}
              >
                <div className="py-1">
                  {!shouldHideLike && (
                    <button
                      type="button"
                      onClick={handleToggleLike}
                      className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                    >
                      <HeartIconSVG
                        filled={isLiked}
                        className={`w-5 h-5 shrink-0 ${
                          isLiked
                            ? 'text-destructive fill-current'
                            : 'text-muted-foreground'
                        }`}
                      />
                      <span className="font-medium">
                        {isLiked
                          ? 'Remove from Liked Songs'
                          : 'Save to Your Library'}
                      </span>
                    </button>
                  )}

                  {!isLocked && (
                    <>
                      <button
                        type="button"
                        onClick={handlePlayNow}
                        className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                      >
                        <PlayIconSVG className="w-5 h-5 text-primary shrink-0" />
                        <span>Play Now</span>
                      </button>
                      <button
                        type="button"
                        onClick={handlePlayNext}
                        className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                      >
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          className="w-5 h-5 text-muted-foreground shrink-0"
                        >
                          <polygon
                            points="5 4 15 12 5 20 5 4"
                            fill="currentColor"
                          />
                          <line
                            x1="19"
                            y1="5"
                            x2="19"
                            y2="19"
                            strokeWidth="2.5"
                          />
                        </svg>
                        <span>Play Next</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleAddToQueue}
                        className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                      >
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          className="w-5 h-5 text-muted-foreground shrink-0"
                        >
                          <line x1="8" y1="6" x2="21" y2="6" />
                          <line x1="8" y1="12" x2="21" y2="12" />
                          <line x1="8" y1="18" x2="16" y2="18" />
                          <line
                            x1="3"
                            y1="6"
                            x2="3.01"
                            y2="6"
                            strokeWidth="3"
                          />
                          <line
                            x1="3"
                            y1="12"
                            x2="3.01"
                            y2="12"
                            strokeWidth="3"
                          />
                          <line
                            x1="3"
                            y1="18"
                            x2="3.01"
                            y2="18"
                            strokeWidth="3"
                          />
                        </svg>
                        <span>Add to Queue</span>
                      </button>
                      {activeJamRoom && !isPersonal && (
                        <button
                          type="button"
                          onClick={handleAddToJam}
                          className="w-full h-12 px-5 flex items-center gap-3.5 text-success font-medium hover:bg-success-soft active:bg-success/15 transition-colors text-left cursor-pointer"
                        >
                          <span className="text-base shrink-0">🎧</span>
                          <span>Add to Jam Queue</span>
                        </button>
                      )}
                    </>
                  )}
                </div>

                <div className="py-1">
                  {!hideAddToPlaylist && (
                    <button
                      type="button"
                      onClick={handleOpenPlaylistModal}
                      className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="w-5 h-5 text-muted-foreground shrink-0"
                      >
                        <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
                      </svg>
                      <span>Add to Playlist...</span>
                    </button>
                  )}
                  {onRemoveFromPlaylist && (
                    <button
                      type="button"
                      onClick={handleRemoveFromPlaylist}
                      className="w-full h-12 px-5 flex items-center gap-3.5 text-destructive hover:bg-destructive/10 active:bg-destructive/15 transition-colors text-left cursor-pointer"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="w-5 h-5 text-destructive shrink-0"
                      >
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        <line x1="10" y1="11" x2="10" y2="17" />
                        <line x1="14" y1="11" x2="14" y2="17" />
                      </svg>
                      <span>Remove from this Playlist</span>
                    </button>
                  )}
                  {customActions?.map((act, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        setIsOpen(false)
                        act.onClick(track)
                      }}
                      className={`w-full h-12 px-5 flex items-center gap-3.5 text-left cursor-pointer ${
                        act.danger
                          ? 'text-destructive hover:bg-destructive/10 active:bg-destructive/15'
                          : 'text-foreground hover:bg-muted active:bg-muted'
                      }`}
                    >
                      {act.icon && (
                        <span className="w-5 h-5 shrink-0 flex items-center justify-center">
                          {act.icon}
                        </span>
                      )}
                      <span className="truncate">{act.label}</span>
                    </button>
                  ))}
                </div>

                <div className="py-1">
                  {!hideGoToArtist && (
                    <>
                      {(parsedCredits.primary.slug || parsedCredits.primary.id || track.artistSlug || track.artistId) && (
                        <button
                          type="button"
                          onClick={(e) =>
                            handleGoToArtist(e, {
                              id: parsedCredits.primary.id || track.artistId,
                              slug: parsedCredits.primary.slug || track.artistSlug,
                              name: parsedCredits.primary.name || track.artistName,
                            })
                          }
                          className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                        >
                          <svg
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            className="w-5 h-5 text-muted-foreground shrink-0"
                          >
                            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                            <circle cx="12" cy="7" r="4" />
                          </svg>
                          <span className="truncate">
                            Go to Artist ({parsedCredits.primary.name})
                          </span>
                        </button>
                      )}

                      {parsedCredits.collaborators.map((collab, idx) => (
                        <button
                          key={collab.name + idx}
                          type="button"
                          onClick={(e) =>
                            handleGoToArtist(e, {
                              id: collab.id,
                              slug: collab.slug,
                              name: collab.name,
                            })
                          }
                          className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                        >
                          <svg
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            className="w-5 h-5 text-muted-foreground shrink-0"
                          >
                            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                            <circle cx="9" cy="7" r="4" />
                            <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                          </svg>
                          <span className="truncate">
                            Go to {collab.role || 'Collaborator'} ({collab.name})
                          </span>
                        </button>
                      ))}
                    </>
                  )}
                  {!hideGoToAlbum && (track.albumSlug || track.albumId) && (
                    <button
                      type="button"
                      onClick={handleGoToAlbum}
                      className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                    >
                      <DiscIconSVG className="w-5 h-5 text-muted-foreground shrink-0" />
                      <span className="truncate">Go to Release</span>
                    </button>
                  )}
                  {!shouldHideShare && (
                    <button
                      type="button"
                      onClick={handleShareTrack}
                      className="w-full h-12 px-5 flex items-center gap-3.5 text-foreground hover:bg-muted active:bg-muted transition-colors text-left cursor-pointer"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        className="w-5 h-5 text-muted-foreground shrink-0"
                      >
                        <circle cx="18" cy="5" r="3" />
                        <circle cx="6" cy="12" r="3" />
                        <circle cx="18" cy="19" r="3" />
                        <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                        <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                      </svg>
                      <span>Share Track</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Visual Feedback Toast */}
      {toastMessage &&
        canUsePortal &&
        createPortal(
          <div
            style={{ zIndex: 9999999 }}
            className="fixed bottom-[calc(env(safe-area-inset-bottom)+8rem)] left-1/2 -translate-x-1/2 font-eyebrow text-eyebrow uppercase tracking-wider py-2 px-4 bg-foreground text-background shadow-xl rounded-md pointer-events-none animate-in fade-in duration-150"
          >
            ✓ {toastMessage}
          </div>,
          document.body,
        )}
    </>
  )
})
