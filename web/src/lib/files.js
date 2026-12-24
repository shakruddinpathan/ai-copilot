// Reads a chosen file in the browser.
const read = (file) => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result));
  r.onerror = () => no(new Error("Couldn't read that file"));
  r.readAsDataURL(file);
});
export const fileToBase64 = async (file) => (await read(file)).split(",")[1] || "";
// Logos and avatars are stored as data: URLs, so they must stay small
export async function imageToDataUrl(file) {
  if (file.size > 200 * 1024) throw new Error("Image is too large (max 200 KB).");
  return read(file);
}
