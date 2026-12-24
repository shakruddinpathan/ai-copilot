// Dates and counts as text.
export const when = (iso) => new Date(iso).toLocaleString();
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
