'use strict';

// Dependency-free Cognito JWT verifier (RS256 signature + issuer + audience + token_use + expiry).
// Configured through the COGNITO_USER_POOL_ID and COGNITO_APP_CLIENT_ID environment variables
// (set by template.yaml). Until both are set, isConfigured() is false and the Lambda rejects every request.

const https = require('https');
const crypto = require('crypto');

const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID || '';
const APP_CLIENT_ID = process.env.COGNITO_APP_CLIENT_ID || '';
const POOL_REGION = USER_POOL_ID.split('_')[0];
const ISSUER = `https://cognito-idp.${POOL_REGION}.amazonaws.com/${USER_POOL_ID}`;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const JWKS_TTL_MS = 6 * 60 * 60 * 1000;
// Unknown kids trigger at most one JWKS refetch per interval, so forged kids cannot hammer Cognito.
const JWKS_MIN_REFRESH_MS = 5 * 60 * 1000;
const CLOCK_SKEW_S = 30;

let keyCache = new Map();
let keysFetchedAt = 0;
let inflight = null;

function isConfigured() {
  return /^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/.test(USER_POOL_ID) && APP_CLIENT_ID.length > 0;
}

function fetchJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`JWKS HTTP ${res.statusCode}`));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('JWKS request timed out')));
    req.on('error', reject);
  });
}

function refreshKeys() {
  if (!inflight) {
    inflight = fetchJson(JWKS_URL)
      .then((jwks) => {
        const next = new Map();
        for (const jwk of jwks.keys || []) {
          if (jwk.kty === 'RSA' && jwk.kid) {
            next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
          }
        }
        keyCache = next;
        keysFetchedAt = Date.now();
      })
      .catch((err) => { throw new Error(`JWKS unavailable: ${err.message}`); })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

async function getKey(kid) {
  const age = Date.now() - keysFetchedAt;
  const stale = keysFetchedAt === 0 || age > JWKS_TTL_MS;
  if (stale || (!keyCache.has(kid) && age > JWKS_MIN_REFRESH_MS)) {
    await refreshKeys();
  }
  return keyCache.get(kid);
}

function decodePart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Verifies an ID token issued by your Cognito user pool for your app client.
 * Throws on any failure; returns the verified claims on success.
 */
async function verifyCognitoToken(token) {
  if (!isConfigured()) throw new Error('Authentication is not configured');
  if (typeof token !== 'string' || token.length > 8192) throw new Error('Missing token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Malformed token');

  let header;
  let claims;
  try {
    header = decodePart(parts[0]);
    claims = decodePart(parts[1]);
  } catch {
    throw new Error('Malformed token');
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('Unsupported token algorithm');

  const key = await getKey(header.kid);
  if (!key) throw new Error('Unknown signing key');

  const signatureValid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url')
  );
  if (!signatureValid) throw new Error('Invalid signature');

  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== ISSUER) throw new Error('Invalid issuer');
  if (claims.aud !== APP_CLIENT_ID) throw new Error('Invalid audience');
  if (claims.token_use !== 'id') throw new Error('Invalid token use');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < now) throw new Error('Token expired');
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_S > now) throw new Error('Token issued in the future');

  return claims;
}

function getGroups(claims) {
  const groups = claims['cognito:groups'];
  if (Array.isArray(groups)) return groups;
  if (typeof groups === 'string' && groups) return groups.split(',').map((g) => g.trim());
  return [];
}

module.exports = { verifyCognitoToken, getGroups, isConfigured };