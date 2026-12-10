/** The API URL carries the device token: only https, or plain http to the local machine. */
export function validateApiUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new Error('SORTHA_API_URL is not a valid URL')
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('SORTHA_API_URL must use https (http is allowed only for localhost/127.0.0.1)')
  }
  return raw.replace(/\/+$/, '')
}
