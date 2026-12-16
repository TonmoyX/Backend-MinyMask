/** A call's history entry: stored as JSON in messages.content (kind 'call'). That JSON never leaves the server. */
export type CallRecord = { kind: 'audio' | 'video'; status: 'ended' | 'missed' | 'declined' | 'busy'; duration: number; group?: boolean; participants?: number };

export function parseCall(content: string): CallRecord | null {
  try {
    const c = JSON.parse(content);
    return { kind: c.kind === 'video' ? 'video' : 'audio', status: c.status, duration: Number(c.duration) || 0, group: !!c.group, participants: Number(c.participants) || 0 };
  } catch {
    return null;
  }
}

/** What people read instead: chat list, replies, pins, reports. */
export function callLabel(content: string): string {
  const c = parseCall(content);
  const what = `${c?.group ? 'Group ' : ''}${c?.kind === 'video' ? 'video' : 'voice'} call`;
  const text = !c || c.status === 'ended' ? what : `${c.status === 'declined' ? 'Declined' : 'Missed'} ${what.toLowerCase()}`;
  return `📞 ${text[0]!.toUpperCase()}${text.slice(1)}`;
}

/** A message's text as shown to anyone: calls as words, everything else unchanged. */
export const messageText = (kind: string | null | undefined, content: string | null | undefined): string =>
  kind === 'call' ? callLabel(content ?? '') : (content ?? '');
