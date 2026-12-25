export function commentReceiptMarker(receiptId: string): string {
  return `[crux-jira-receipt:${receiptId}]`
}

export function matchesCommentReceipt(body: string, receiptId: string): boolean {
  return body.endsWith(commentReceiptMarker(receiptId)) || body.endsWith(`[trellis-jira-receipt:${receiptId}]`)
}
