// Dates and counts as text.
export const when = (iso) => new Date(iso).toLocaleString();
// "12 minutes", "1 h 5 min": how long the setup took
export const setupTook = (m) => (m < 60 ? plural(Math.max(1, Math.round(m)), "minute") : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`);
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
