/** The Node adapter supplies this value after applying its trusted-proxy policy. */
export function securityClientIp(request, env, fallback = 'local-or-proxy') {
  if (env && Object.prototype.hasOwnProperty.call(env, 'SECURITY_CLIENT_IP')) {
    const value = env.SECURITY_CLIENT_IP;
    // Invalid adapter data must not fall back to a spoofable request header.
    return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\s\x00-\x1f\x7f]/.test(value) ? value : fallback;
  }
  // The legacy Worker receives this header from Cloudflare. The standalone
  // adapter removes incoming forwarding headers and always sets the env key.
  const legacy = request.headers.get('cf-connecting-ip');
  return legacy && legacy.length <= 128 && !/[\s\x00-\x1f\x7f]/.test(legacy) ? legacy : fallback;
}
