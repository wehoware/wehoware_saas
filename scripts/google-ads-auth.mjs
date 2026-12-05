/**
 * One-time Google Ads OAuth helper.
 *
 * Run:  node scripts/google-ads-auth.mjs
 *
 * Opens a browser consent screen for the Google account that owns the Ads
 * account, captures the callback on localhost, exchanges it, and prints the
 * GOOGLE_ADS_REFRESH_TOKEN line to paste into Amplify env vars.
 *
 * Prerequisite (one-time, ~1 min): in Google Cloud Console → the OAuth client
 * used by GOOGLE_CLIENT_ID → add http://localhost:8787/callback as an
 * authorized redirect URI.
 */
import http from 'http';
import { exec } from 'child_process';
import crypto from 'crypto';

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET env first (copy from .env.local)');
  process.exit(1);
}

const PORT = 8787;
const REDIRECT = `http://localhost:${PORT}/callback`;
const state = crypto.randomBytes(8).toString('hex');

const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: 'https://www.googleapis.com/auth/adwords',
  access_type: 'offline',
  prompt: 'consent',
  state,
});

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  if (u.pathname !== '/callback') return res.end('waiting');
  if (u.searchParams.get('state') !== state) return res.end('state mismatch — aborting');
  const code = u.searchParams.get('code');
  if (!code) return res.end('no code — denied?');

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT, grant_type: 'authorization_code',
    }),
  });
  const data = await tokenRes.json();
  res.end('<h2>Done — you can close this tab and check the terminal.</h2>');
  server.close();

  if (!data.refresh_token) {
    console.error('\nNo refresh token returned. Response:', JSON.stringify(data).slice(0, 300));
    console.error('Most common cause: consent previously granted without offline access — re-run and use a different Google account or revoke access at myaccount.google.com/permissions first.');
    process.exit(1);
  }
  console.log('\n========================================');
  console.log('SUCCESS — paste this into Amplify env vars:');
  console.log('========================================\n');
  console.log(`GOOGLE_ADS_REFRESH_TOKEN=${data.refresh_token}\n`);
  process.exit(0);
});

server.listen(PORT, () => {
  console.log('Opening browser for Google consent…');
  console.log('Sign in with the Google account that administers the Ads account.\n');
  exec(`open "${authUrl}"`);
  console.log('(if the browser did not open, visit this URL manually:)\n' + authUrl + '\n');
});
