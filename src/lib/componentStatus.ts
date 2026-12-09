/**
 * The days of uptime that the Component Status section shows. The endpoint
 * accepts only the values of `ACCEPTED_DAYS`, so that a visitor cannot make new
 * CDN cache entries.
 */
export const COMPONENT_STATUS_DAYS = 60;

/**
 * The days that the status badge in the footer of www.datocms.com asks for.
 * The badge reads only the status of each component.
 */
export const STATUS_BADGE_DAYS = 1;

/**
 * The values of `days` that the endpoint accepts. Each value is one CDN cache
 * entry, thus keep this list short.
 */
export const ACCEPTED_DAYS: readonly number[] = [
  COMPONENT_STATUS_DAYS,
  STATUS_BADGE_DAYS,
];
