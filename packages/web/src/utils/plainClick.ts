/**
 * A plain left click, which the app handles itself. On a link, any other
 * click (Ctrl, Cmd, Shift, Alt) is left to the browser: a new tab or window.
 */
export function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
