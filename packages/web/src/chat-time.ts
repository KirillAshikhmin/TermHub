/** Нулевая метка в истории означает, что агент не записал время. */
export function appendChatTime(parent: HTMLElement, at?: number): void {
  if (!at || !Number.isFinite(at)) return;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return;
  const two = (n: number) => String(n).padStart(2, '0');
  const clock = `${two(date.getHours())}:${two(date.getMinutes())}`;
  const time = document.createElement('time');
  time.className = 'th-chat-time';
  time.dateTime = date.toISOString();
  time.textContent = clock;
  time.title = `${two(date.getDate())}.${two(date.getMonth() + 1)}.${date.getFullYear()} ${clock}:${two(date.getSeconds())}`;
  time.setAttribute('aria-label', time.title);
  parent.append(time);
}
