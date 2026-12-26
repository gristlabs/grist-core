/**
 * Isolates a string from the surrounding text, so that it is not affected
 * by the directionality of the surrounding text.
 */
export const isolate = (text: string) => `\u2068${text}\u2069`;

/**
 * Get the correct Unicode direction mark for the current interface direction.
 */
export const directionMark = () =>
  getComputedStyle(document.documentElement).direction === "rtl" ? "\u200F" : "\u200E";
