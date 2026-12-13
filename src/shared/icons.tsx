/* eslint-disable react-refresh/only-export-components -- The shared module exports the icon slot list and the components created from it. */
import {forwardRef, useSyncExternalStore, type ComponentType, type ReactNode, type Ref} from 'react'
import {
  Activity as LucideActivity,
  Album as LucideAlbum,
  AlertCircle as LucideAlertCircle,
  ArrowDown as LucideArrowDown,
  ArrowDownToLine as LucideArrowDownToLine,
  ArrowDownUp as LucideArrowDownUp,
  ArrowLeft as LucideArrowLeft,
  ArrowRight as LucideArrowRight,
  ArrowUp as LucideArrowUp,
  ArrowUpCircle as LucideArrowUpCircle,
  ArrowUpDown as LucideArrowUpDown,
  ArrowUpFromLine as LucideArrowUpFromLine,
  ArrowUpRight as LucideArrowUpRight,
  AudioLines as LucideAudioLines,
  Bookmark as LucideBookmark,
  BookmarkPlus as LucideBookmarkPlus,
  CalendarDays as LucideCalendarDays,
  Captions as LucideCaptions,
  ChartNoAxesColumn as LucideChartNoAxesColumn,
  ChartNoAxesColumnIncreasing as LucideChartNoAxesColumnIncreasing,
  Check as LucideCheck,
  CheckCircle2 as LucideCheckCircle2,
  ChevronDown as LucideChevronDown,
  ChevronLeft as LucideChevronLeft,
  ChevronRight as LucideChevronRight,
  ChevronUp as LucideChevronUp,
  CircleAlert as LucideCircleAlert,
  CircleCheck as LucideCircleCheck,
  ClipboardPaste as LucideClipboardPaste,
  Clock3 as LucideClock3,
  Cloud as LucideCloud,
  Columns2 as LucideColumns2,
  Copy as LucideCopy,
  Disc as LucideDisc,
  Download as LucideDownload,
  Expand as LucideExpand,
  ExternalLink as LucideExternalLink,
  Eye as LucideEye,
  EyeOff as LucideEyeOff,
  FileAudio as LucideFileAudio,
  FileText as LucideFileText,
  Flame as LucideFlame,
  Folder as LucideFolder,
  FolderHeart as LucideFolderHeart,
  FolderInput as LucideFolderInput,
  FolderOpen as LucideFolderOpen,
  FolderOutput as LucideFolderOutput,
  FolderPlus as LucideFolderPlus,
  FolderSync as LucideFolderSync,
  Gauge as LucideGauge,
  Globe as LucideGlobe,
  GripHorizontal as LucideGripHorizontal,
  GripVertical as LucideGripVertical,
  HardDrive as LucideHardDrive,
  Headphones as LucideHeadphones,
  Heart as LucideHeart,
  History as LucideHistory,
  Home as LucideHome,
  Image as LucideImage,
  ImagePlus as LucideImagePlus,
  Info as LucideInfo,
  Keyboard as LucideKeyboard,
  Languages as LucideLanguages,
  Layers as LucideLayers,
  Library as LucideLibrary,
  Link2 as LucideLink2,
  ListChecks as LucideListChecks,
  ListFilter as LucideListFilter,
  ListMusic as LucideListMusic,
  ListOrdered as LucideListOrdered,
  ListPlus as LucideListPlus,
  ListTree as LucideListTree,
  ListVideo as LucideListVideo,
  LoaderCircle as LucideLoaderCircle,
  LocateFixed as LucideLocateFixed,
  LockKeyhole as LucideLockKeyhole,
  LockKeyholeOpen as LucideLockKeyholeOpen,
  LogIn as LucideLogIn,
  LogOut as LucideLogOut,
  Maximize2 as LucideMaximize2,
  Menu as LucideMenu,
  MessageCircle as LucideMessageCircle,
  MessageSquarePlus as LucideMessageSquarePlus,
  MessageSquareText as LucideMessageSquareText,
  Minimize2 as LucideMinimize2,
  Minus as LucideMinus,
  Monitor as LucideMonitor,
  MonitorPlay as LucideMonitorPlay,
  Moon as LucideMoon,
  MoreHorizontal as LucideMoreHorizontal,
  MoreVertical as LucideMoreVertical,
  Move as LucideMove,
  Music2 as LucideMusic2,
  Palette as LucidePalette,
  PanelBottomClose as LucidePanelBottomClose,
  Pause as LucidePause,
  Pencil as LucidePencil,
  PictureInPicture2 as LucidePictureInPicture2,
  Play as LucidePlay,
  Plus as LucidePlus,
  Power as LucidePower,
  Puzzle as LucidePuzzle,
  QrCode as LucideQrCode,
  Radio as LucideRadio,
  RefreshCw as LucideRefreshCw,
  Repeat1 as LucideRepeat1,
  Repeat2 as LucideRepeat2,
  RotateCcw as LucideRotateCcw,
  RotateCw as LucideRotateCw,
  ScanSearch as LucideScanSearch,
  Search as LucideSearch,
  SearchX as LucideSearchX,
  Send as LucideSend,
  Settings as LucideSettings,
  Settings2 as LucideSettings2,
  Shapes as LucideShapes,
  Share as LucideShare,
  ShieldCheck as LucideShieldCheck,
  Shuffle as LucideShuffle,
  SkipBack as LucideSkipBack,
  SkipForward as LucideSkipForward,
  SlidersHorizontal as LucideSlidersHorizontal,
  Smartphone as LucideSmartphone,
  Smile as LucideSmile,
  Sparkles as LucideSparkles,
  Square as LucideSquare,
  SquareCheck as LucideSquareCheck,
  Star as LucideStar,
  Sun as LucideSun,
  Timer as LucideTimer,
  Trash2 as LucideTrash2,
  TriangleAlert as LucideTriangleAlert,
  Tv as LucideTv,
  TvMinimalPlay as LucideTvMinimalPlay,
  Type as LucideType,
  Unlink2 as LucideUnlink2,
  UserRound as LucideUserRound,
  UserRoundMinus as LucideUserRoundMinus,
  UserRoundPlus as LucideUserRoundPlus,
  Volume2 as LucideVolume2,
  VolumeX as LucideVolumeX,
  WandSparkles as LucideWandSparkles,
  Waves as LucideWaves,
  X as LucideX,
  Zap as LucideZap,
  type LucideIcon,
  type LucideProps
} from 'lucide-react'
import type {IconDeclaration, IconReference} from '../../packages/plugin-sdk/sdk.mjs'
import type {IconSlot, IconThemeDocument, IconThemeOptions, IconThemePaint, IconThemePath, IconThemeShape} from '../../packages/plugin-sdk/theme.mjs'
import {useExtensionIconTheme} from '../services/extensionIconTheme'

export type {LucideIcon, LucideProps} from 'lucide-react'

export {ICON_SLOTS} from '../../packages/plugin-sdk/theme.mjs'
export type {IconSlot} from '../../packages/plugin-sdk/theme.mjs'

type AppIconProps = LucideProps & {
  name: IconSlot
  fallback: ComponentType<LucideProps>
  active?: boolean
  theme?: IconThemeDocument | null
  ref?: Ref<SVGSVGElement>
}

export function AppIcon({name, fallback: Fallback, active, theme, ref, ...props}: AppIconProps) {
  const current = useExtensionIconTheme(state => (theme === undefined ? state.document : theme))
  const shape = current?.icons[name]
  if (!shape) return <Fallback ref={ref} {...props} />

  return <VectorIcon {...props} ref={ref} name={name} active={active} shape={shape} defaults={current?.defaults} originalName={Fallback.displayName} />
}

const themeListeners = new Set<() => void>()
let themeObserver: MutationObserver | undefined
const isDarkTheme = () => document.documentElement.dataset.theme === 'dark'
const serverTheme = () => false

function subscribeToTheme(listener: () => void) {
  themeListeners.add(listener)
  if (!themeObserver) {
    themeObserver = new MutationObserver(() => {
      for (const notify of themeListeners) notify()
    })
    themeObserver.observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']})
  }
  return () => {
    themeListeners.delete(listener)
    if (!themeListeners.size) {
      themeObserver?.disconnect()
      themeObserver = undefined
    }
  }
}

function iconPaint(value: IconThemePaint | undefined) {
  return value?.startsWith('#') ? `var(--icon-theme-solid-foreground, ${value})` : undefined
}

function renderIconPath(path: IconThemePath, index: number, dark: boolean, sizeScale: number) {
  if (typeof path === 'string') return <path key={index} d={path.replace(/\s+/g, ' ')} />
  const fill = (dark ? path.darkFill : undefined) ?? path.fill
  const stroke = (dark ? path.darkStroke : undefined) ?? path.stroke
  return <path key={index} d={path.d.replace(/\s+/g, ' ')} fillRule={path.fillRule} opacity={path.opacity} fill={fill} stroke={stroke} strokeWidth={path.strokeWidth === undefined ? undefined : path.strokeWidth * sizeScale} style={{fill: iconPaint(fill), stroke: iconPaint(stroke)}} />
}

function VectorIcon({
  name,
  active,
  shape,
  defaults,
  originalName,
  ref,
  ...props
}: Omit<AppIconProps, 'fallback' | 'theme' | 'name'> & {
  name: string
  shape: IconThemeShape
  defaults?: IconThemeOptions
  originalName?: string
}) {
  const dark = useSyncExternalStore(subscribeToTheme, isDarkTheme, serverTheme)
  const {size = 24, color = 'currentColor', className, fill, strokeWidth, absoluteStrokeWidth, children, ...svg} = props
  const icon: Exclude<IconThemeShape, IconThemePath[]> = Array.isArray(shape) ? {paths: shape} : shape
  const {filled} = icon
  const fillColor = fill && fill !== 'none' ? fill : color
  const useFilled = Boolean(filled && (active || (fill && fill !== 'none') || svg['aria-pressed'] === true || className?.split(/\s+/).includes('liked')))
  const paths = (useFilled && filled) || icon.paths
  const options = {...defaults, ...icon}
  const multicolor = [...icon.paths, ...(filled || [])].some(path => typeof path !== 'string' && [path.fill, path.darkFill, path.stroke, path.darkStroke].some(paint => paint?.startsWith('#')))
  const hasStroke = paths.some(path => typeof path !== 'string' && [path.stroke, path.darkStroke].some(paint => paint && paint !== 'none'))
  const viewBox = (options.viewBox ?? '0 0 24 24').replace(/\s+/g, ' ')
  const isStroke = !useFilled && options.mode === 'stroke'
  const scale =
    Math.max(
      ...viewBox
        .trim()
        .split(/[\s,]+/)
        .slice(2)
        .map(Number)
    ) / 24
  const sizeScale = absoluteStrokeWidth && Number(size) > 0 ? 24 / Number(size) : 1
  const width = strokeWidth === undefined ? (options.strokeWidth ?? 2) : Number(strokeWidth) * scale
  const strokeAttrs =
    isStroke || hasStroke
      ? {
          strokeWidth: Number.isFinite(width) ? width * sizeScale : strokeWidth,
          strokeLinecap: svg.strokeLinecap ?? options.strokeLinecap ?? 'round',
          strokeLinejoin: svg.strokeLinejoin ?? options.strokeLinejoin ?? 'round'
        }
      : undefined
  const a11y = children || Object.keys(svg).some(key => key.startsWith('aria-') || key === 'role' || key === 'title')
  const originalClass = originalName?.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

  return (
    <svg
      ref={ref}
      width={size}
      height={size}
      aria-hidden={a11y ? undefined : true}
      {...svg}
      viewBox={viewBox}
      fill={isStroke ? (fill ?? 'none') : fillColor}
      stroke={isStroke ? (svg.stroke ?? color) : 'none'}
      {...strokeAttrs}
      className={['lucide', originalClass && `lucide-${originalClass}`, className].filter(Boolean).join(' ')}
      data-icon-slot={name}
      data-icon-filled={useFilled || undefined}
      data-icon-multicolor={multicolor || undefined}
    >
      {paths.map((path, index) => renderIconPath(path, index, dark, sizeScale))}
      {children}
    </svg>
  )
}

const hostIcons = new Map<string, {slot: IconSlot; fallback: LucideIcon}>()
export type IconOwner = {
  manifest: {id: string; contributes?: {icons?: IconDeclaration[]}}
  digest?: string
  iconDocuments?: Record<string, IconThemeDocument>
}

// Documents belong to the verified installation snapshot. Never look up a
// package name globally or substitute a remote URL for a missing shape.
export function ResourceIcon({owner, icon, active, size = 18, fallback = null}: {readonly owner: IconOwner; readonly icon: IconReference; readonly active?: boolean; readonly size?: number; readonly fallback?: ReactNode}) {
  const missing = <>{fallback}</>
  if (icon.kind === 'host') {
    const entry = hostIcons.get(icon.id)
    return entry ? <AppIcon name={entry.slot} fallback={entry.fallback} active={active} size={size} /> : missing
  }
  const resource = owner.manifest.contributes?.icons?.find(candidate => candidate.id === icon.id)
  if (!resource || !owner.digest) return missing
  const document = owner.iconDocuments?.[resource.entry]
  if (!document || !Object.hasOwn(document.icons, resource.name)) return missing
  return <VectorIcon key={JSON.stringify([owner.manifest.id, owner.digest, icon.id])} name={icon.id} shape={document.icons[resource.name]} defaults={document.defaults} active={active} size={size} />
}

function themed(slot: IconSlot, fallback: LucideIcon) {
  hostIcons.set(slot, {slot, fallback})
  const Icon = forwardRef<SVGSVGElement, LucideProps & {active?: boolean; theme?: IconThemeDocument | null}>((props, ref) => <AppIcon {...props} ref={ref} name={slot} fallback={fallback} />)
  Icon.displayName = fallback.displayName
  return Icon
}

export const Activity = themed('activity', LucideActivity)
export const Album = themed('album', LucideAlbum)
export const AlertCircle = themed('circle-alert', LucideAlertCircle)
export const ArrowDown = themed('arrow-down', LucideArrowDown)
export const ArrowDownToLine = themed('arrow-down-to-line', LucideArrowDownToLine)
export const ArrowDownUp = themed('arrow-down-up', LucideArrowDownUp)
export const ArrowLeft = themed('arrow-left', LucideArrowLeft)
export const ArrowRight = themed('arrow-right', LucideArrowRight)
export const ArrowUp = themed('arrow-up', LucideArrowUp)
export const ArrowUpCircle = themed('arrow-up-circle', LucideArrowUpCircle)
export const ArrowUpDown = themed('arrow-up-down', LucideArrowUpDown)
export const ArrowUpFromLine = themed('arrow-up-from-line', LucideArrowUpFromLine)
export const ArrowUpRight = themed('arrow-up-right', LucideArrowUpRight)
export const AudioLines = themed('audio-lines', LucideAudioLines)
export const Bookmark = themed('bookmark', LucideBookmark)
export const BookmarkPlus = themed('bookmark-plus', LucideBookmarkPlus)
export const CalendarDays = themed('calendar-days', LucideCalendarDays)
export const Captions = themed('captions', LucideCaptions)
export const ChartNoAxesColumn = themed('chart-no-axes-column', LucideChartNoAxesColumn)
export const ChartNoAxesColumnIncreasing = themed('chart-no-axes-column-increasing', LucideChartNoAxesColumnIncreasing)
export const Check = themed('check', LucideCheck)
export const CheckCircle2 = themed('circle-check', LucideCheckCircle2)
export const ChevronDown = themed('chevron-down', LucideChevronDown)
export const ChevronLeft = themed('chevron-left', LucideChevronLeft)
export const ChevronRight = themed('chevron-right', LucideChevronRight)
export const ChevronUp = themed('chevron-up', LucideChevronUp)
export const CircleAlert = themed('circle-alert', LucideCircleAlert)
export const CircleCheck = themed('circle-check', LucideCircleCheck)
export const ClipboardPaste = themed('clipboard-paste', LucideClipboardPaste)
export const Clock3 = themed('clock', LucideClock3)
export const Cloud = themed('cloud', LucideCloud)
export const Columns2 = themed('columns2', LucideColumns2)
export const Copy = themed('copy', LucideCopy)
export const Disc = themed('disc', LucideDisc)
export const Download = themed('download', LucideDownload)
export const Expand = themed('expand', LucideExpand)
export const ExternalLink = themed('external-link', LucideExternalLink)
export const Eye = themed('eye', LucideEye)
export const EyeOff = themed('eye-off', LucideEyeOff)
export const FileAudio = themed('file-audio', LucideFileAudio)
export const FileText = themed('file-text', LucideFileText)
export const Flame = themed('flame', LucideFlame)
export const Folder = themed('folder', LucideFolder)
export const FolderHeart = themed('folder-heart', LucideFolderHeart)
export const FolderInput = themed('folder-input', LucideFolderInput)
export const FolderOpen = themed('folder-open', LucideFolderOpen)
export const FolderOutput = themed('folder-output', LucideFolderOutput)
export const FolderPlus = themed('folder-plus', LucideFolderPlus)
export const FolderSync = themed('folder-sync', LucideFolderSync)
export const Gauge = themed('gauge', LucideGauge)
export const Globe = themed('globe', LucideGlobe)
export const GripHorizontal = themed('grip-horizontal', LucideGripHorizontal)
export const GripVertical = themed('grip-vertical', LucideGripVertical)
export const HardDrive = themed('hard-drive', LucideHardDrive)
export const Headphones = themed('headphones', LucideHeadphones)
export const Heart = themed('heart', LucideHeart)
export const History = themed('history', LucideHistory)
export const Home = themed('home', LucideHome)
export const Image = themed('image', LucideImage)
export const ImagePlus = themed('image-plus', LucideImagePlus)
export const Info = themed('info', LucideInfo)
export const Keyboard = themed('keyboard', LucideKeyboard)
export const Languages = themed('languages', LucideLanguages)
export const Layers = themed('layers', LucideLayers)
export const Library = themed('library', LucideLibrary)
export const Link2 = themed('link2', LucideLink2)
export const ListChecks = themed('list-checks', LucideListChecks)
export const ListFilter = themed('filter', LucideListFilter)
export const ListMusic = themed('list-music', LucideListMusic)
export const ListOrdered = themed('list-ordered', LucideListOrdered)
export const ListPlus = themed('list-plus', LucideListPlus)
export const ListTree = themed('list-tree', LucideListTree)
export const ListVideo = themed('list-video', LucideListVideo)
export const LoaderCircle = themed('loader', LucideLoaderCircle)
export const LocateFixed = themed('locate-fixed', LucideLocateFixed)
export const LockKeyhole = themed('lock', LucideLockKeyhole)
export const LockKeyholeOpen = themed('unlock', LucideLockKeyholeOpen)
export const LogIn = themed('log-in', LucideLogIn)
export const LogOut = themed('log-out', LucideLogOut)
export const Maximize2 = themed('maximize', LucideMaximize2)
export const Menu = themed('menu', LucideMenu)
export const MessageCircle = themed('message-circle', LucideMessageCircle)
export const MessageSquarePlus = themed('message-square-plus', LucideMessageSquarePlus)
export const MessageSquareText = themed('message-square-text', LucideMessageSquareText)
export const Minimize2 = themed('minimize', LucideMinimize2)
export const Minus = themed('minus', LucideMinus)
export const Monitor = themed('monitor', LucideMonitor)
export const MonitorPlay = themed('monitor-play', LucideMonitorPlay)
export const Moon = themed('moon', LucideMoon)
export const MoreHorizontal = themed('more-horizontal', LucideMoreHorizontal)
export const MoreVertical = themed('more-vertical', LucideMoreVertical)
export const Move = themed('move', LucideMove)
export const Music2 = themed('music', LucideMusic2)
export const Palette = themed('palette', LucidePalette)
export const PanelBottomClose = themed('panel-bottom-close', LucidePanelBottomClose)
export const Pause = themed('pause', LucidePause)
export const Pencil = themed('pencil', LucidePencil)
export const PictureInPicture2 = themed('picture-in-picture', LucidePictureInPicture2)
export const Play = themed('play', LucidePlay)
export const Plus = themed('plus', LucidePlus)
export const Power = themed('power', LucidePower)
export const Puzzle = themed('puzzle', LucidePuzzle)
export const QrCode = themed('qr-code', LucideQrCode)
export const Radio = themed('radio', LucideRadio)
export const RefreshCw = themed('refresh', LucideRefreshCw)
export const Repeat1 = themed('repeat-1', LucideRepeat1)
export const Repeat2 = themed('repeat', LucideRepeat2)
export const RotateCcw = themed('rotate-ccw', LucideRotateCcw)
export const RotateCw = themed('rotate-cw', LucideRotateCw)
export const ScanSearch = themed('scan-search', LucideScanSearch)
export const Search = themed('search', LucideSearch)
export const SearchX = themed('search-x', LucideSearchX)
export const Send = themed('send', LucideSend)
export const Settings = themed('settings', LucideSettings)
export const Settings2 = themed('settings2', LucideSettings2)
export const Shapes = themed('shapes', LucideShapes)
export const Share = themed('share', LucideShare)
export const ShieldCheck = themed('shield-check', LucideShieldCheck)
export const Shuffle = themed('shuffle', LucideShuffle)
export const SkipBack = themed('skip-back', LucideSkipBack)
export const SkipForward = themed('skip-forward', LucideSkipForward)
export const SlidersHorizontal = themed('sliders', LucideSlidersHorizontal)
export const Smartphone = themed('smartphone', LucideSmartphone)
export const Smile = themed('smile', LucideSmile)
export const Sparkles = themed('sparkles', LucideSparkles)
export const Square = themed('square', LucideSquare)
export const SquareCheck = themed('square-check', LucideSquareCheck)
export const Star = themed('star', LucideStar)
export const Sun = themed('sun', LucideSun)
export const Timer = themed('timer', LucideTimer)
export const Trash2 = themed('trash', LucideTrash2)
export const TriangleAlert = themed('triangle-alert', LucideTriangleAlert)
export const Tv = themed('tv', LucideTv)
export const TvMinimalPlay = themed('tv-minimal-play', LucideTvMinimalPlay)
export const Type = themed('type', LucideType)
export const Unlink2 = themed('unlink2', LucideUnlink2)
export const UserRound = themed('user', LucideUserRound)
export const UserRoundMinus = themed('user-minus', LucideUserRoundMinus)
export const UserRoundPlus = themed('user-plus', LucideUserRoundPlus)
export const Volume2 = themed('volume', LucideVolume2)
export const VolumeX = themed('volume-x', LucideVolumeX)
export const WandSparkles = themed('wand-sparkles', LucideWandSparkles)
export const Waves = themed('waves', LucideWaves)
export const X = themed('x', LucideX)
export const Zap = themed('zap', LucideZap)
