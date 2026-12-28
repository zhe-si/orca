import { MobileKeepAliveCheckupCard } from './MobileKeepAliveCheckupCard'

/** Floating keep-alive & OEM permission checkup card opened from the in-call voice drawer. */
export function MobileOemPermissionGuide({
  visible,
  onClose
}: {
  visible: boolean
  onClose: () => void
}): React.JSX.Element | null {
  if (!visible) {
    return null
  }
  return <MobileKeepAliveCheckupCard onClose={onClose} />
}
