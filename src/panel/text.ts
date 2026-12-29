export const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Finds `query` in upper and lower case. Its one group is what it finds. Not `indexOf` on lower-case copies: some
 * characters change their length in lower case.
 */
export const matcherOf = (query: string) => new RegExp(`(${query.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")})`, "iu");
