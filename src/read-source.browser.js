/** read-source.js in a browser, where there are no files to read. */
export async function readSource(file) {
  throw new Error(`Can't read ${file}: this app runs in a browser. Pass the code as "source"`);
}
