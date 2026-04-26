/**
 * lib/gbp.js
 * Google Business Profile data fetcher.
 *
 * Pulls: average rating, total review count, recent reviews, reply rate.
 *
 * Setup (one-time per agency Google account):
 *   1. Enable "Google Business Profile API" in Cloud Console
 *      → APIs & Services → Enable APIs → search "Google Business Profile API"
 *   2. Create OAuth 2.0 credentials
 *      → APIs & Services → Credentials → Create Credentials → OAuth client ID
 *      → Application type: Desktop app → name it "SEO System"
 *      → Download JSON, note client_id and client_secret
 *   3. Run the one-time auth flow:
 *      node scripts/00-auth-gbp.js
 *   4. Copy the printed refresh_token into .env as GBP_REFRESH_TOKEN
 *
 * Per-client config in clients.js:
 *   gbp: {
 *     locationName: 'accounts/123456789/locations/987654321'
 *   }
 *
 * Required .env vars:
 *   GBP_CLIENT_ID
 *   GBP_CLIENT_SECRET
 *   GBP_REFRESH_TOKEN
 */

import { google } from 'googleapis';

const SCOPES = ['https://www.googleapis.com/auth/business.manage'];

export function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GBP_CLIENT_ID,
    process.env.GBP_CLIENT_SECRET,
    'http://localhost:9876/callback',
  );
}

function getAuthenticatedClient() {
  const auth = getOAuthClient();
  auth.setCredentials({ refresh_token: process.env.GBP_REFRESH_TOKEN });
  return auth;
}

/**
 * Pull Google Business Profile data for a client location.
 *
 * @param {object} clientConfig - must have gbp.locationName
 * @returns {object|null} { locationName, rating, totalReviews, replyRate, recentReviews } or null if not configured
 */
export async function pullGBPData(clientConfig) {
  const locationName = clientConfig.gbp?.locationName;
  if (!locationName) return null;

  if (!process.env.GBP_CLIENT_ID || !process.env.GBP_CLIENT_SECRET || !process.env.GBP_REFRESH_TOKEN) {
    console.warn('  ⚠ GBP: missing env vars (GBP_CLIENT_ID, GBP_CLIENT_SECRET, GBP_REFRESH_TOKEN)');
    return null;
  }

  const auth = getAuthenticatedClient();

  // Fetch reviews via mybusinessreviews API
  const reviewsApi = google.mybusinessreviews({ version: 'v1', auth });
  const reviewsRes = await reviewsApi.locations.reviews.list({
    parent: locationName,
    pageSize: 20,
    orderBy: 'updateTime desc',
  });

  const reviews = reviewsRes.data?.reviews || [];
  const avgRating = reviewsRes.data?.averageRating ?? null;
  const totalReviews = reviewsRes.data?.totalReviewCount ?? reviews.length;

  // Compute reply rate from fetched reviews
  const repliedCount = reviews.filter((r) => r.reviewReply?.comment).length;
  const replyRate = reviews.length > 0 ? Math.round((repliedCount / reviews.length) * 100) : null;

  // Format reviews for report
  const recentReviews = reviews.slice(0, 5).map((r) => ({
    reviewer:  r.reviewer?.displayName || 'Anonymous',
    rating:    r.starRating,           // 'ONE'|'TWO'|'THREE'|'FOUR'|'FIVE'
    ratingNum: starRatingToNum(r.starRating),
    comment:   r.comment ? r.comment.slice(0, 200) + (r.comment.length > 200 ? '…' : '') : '',
    replied:   !!r.reviewReply?.comment,
    date:      r.updateTime ? new Date(r.updateTime).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '',
  }));

  return {
    locationName,
    rating: avgRating ? Math.round(avgRating * 10) / 10 : null,
    totalReviews,
    replyRate,
    recentReviews,
  };
}

function starRatingToNum(rating) {
  const map = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
  return map[rating] ?? null;
}

export { SCOPES };
