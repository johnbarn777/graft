// Karakeep's public API, as one user, with the key they gave.

/** `base` like http://localhost:3000. Its errors are shown to features, so they carry no details: those go to the log. */
export const karakeep = (base, key) => async (method, path, { query = {}, body } = {}) => {
  const url = new URL(`/api/v1${path}`, base);
  for (const [name, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(name, value);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.error(`${method} ${path}:`, error.cause ?? error);
    throw new Error("Karakeep didn't answer. Try again later");
  }
  const text = await response.text();
  if (response.ok) return text ? JSON.parse(text) : null;
  if (response.status === 401) throw new Error("Karakeep no longer accepts this key. Connect again with a new one");
  if (response.status === 403) throw new Error("The key you connected with doesn't allow this in Karakeep");
  if (response.status === 404) throw new Error("Not found in Karakeep");
  if (response.status === 429) throw new Error("Karakeep is getting too many requests. Try again later");
  console.error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
  throw new Error(response.status < 500 ? `Karakeep refused this (${response.status})` : "Karakeep failed. Try again later");
};
