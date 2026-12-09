/** A return target must be an explicit, same-origin relative path. */
export function safeLearningReturnTo(value, origin) {
  if (typeof value !== 'string' || value.length > 4000 || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) return null;
    return url.pathname + url.search + url.hash;
  } catch { return null; }
}

/** Preserve an inherited invitation capability only as a validated fragment. */
export function safeLearningLabReturnTo(value, origin, inheritedHash) {
  const target = safeLearningReturnTo(value, origin);
  if (!target) return null;
  const url = new URL(target, origin), rooms = url.searchParams.getAll('room');
  if (url.hash || typeof inheritedHash !== 'string' || inheritedHash.length > 200008) return target;
  const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
  if (/^\/interview(?:\.html)?$/.test(url.pathname)) {
    return rooms.length === 1 && uuid.test(rooms[0]) && /^#access=[A-Za-z\d_-]{43}$/.test(inheritedHash) ? target + inheritedHash : target;
  }
  if (!['/', '/index.html', '/sql', '/sql.html', '/api', '/api.html'].includes(url.pathname)) return target;
  const encoded = /^#(?:task|answer)=([jz]\.[A-Za-z\d_-]+)$/.exec(inheritedHash);
  if (encoded && encoded[1].length <= 200000) return target + inheritedHash;
  const live = /^#live=([a-fA-F\d]{8}(?:-[a-fA-F\d]{4}){3}-[a-fA-F\d]{12})\.(?:candidate|observer)\.[A-Za-z\d_-]{43}$/;
  return live.test(inheritedHash) ? target + inheritedHash : target;
}

export function safeLearningVideo(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** Navigation reflects the confirmed account; the server enforces access. */
export function updateLearningLabLinks(root, authenticated) {
  const signedIn = authenticated === true;
  for (const link of root.querySelectorAll('[data-labs-link]')) {
    link.setAttribute('href', signedIn ? '/interview' : '/learning?returnTo=%2Finterview');
    if (link.hasAttribute('data-labs-cta')) link.textContent = signedIn ? 'Посмотреть лаборатории →' : 'Войти, чтобы открыть лаборатории →';
  }
}
