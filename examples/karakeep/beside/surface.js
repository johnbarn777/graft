// What features may do in Karakeep, through its public API and webhooks alone.
import { surface } from "../../../src/index.js";

/** Karakeep's name for what a webhook tells, and ours. */
export const EVENTS = { created: "bookmark.created", edited: "bookmark.updated", crawled: "bookmark.crawled", "ai tagged": "bookmark.aiTagged", deleted: "bookmark.deleted" };

const text = { type: "string" };
const flag = { type: "boolean" };
const cursor = { type: ["string", "null"] };
const names = { type: "array", items: { type: "string", minLength: 1, maxLength: 100 }, maxItems: 50 };
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const id = encodeURIComponent;

const forFeatures = ({ content, ...b }) => ({
  id: b.id,
  type: content.type,
  title: b.title ?? (content.type === "link" ? content.title : null) ?? null,
  url: (content.type === "link" ? content.url : content.sourceUrl) ?? null,
  description: (content.type === "link" && content.description) || null,
  note: b.note ?? null,
  summary: b.summary ?? null,
  archived: b.archived,
  favourited: b.favourited,
  createdAt: b.createdAt,
  tags: b.tags.map(({ id, name, attachedBy }) => ({ id, name, attachedBy })),
});
const BOOKMARK = '{ id, type: "link", "text" or "asset", title, url, description, note, summary, archived, favourited, createdAt, tags: [{ id, name, attachedBy }] }';

/** `as(user)` gives that user's API. `wrote(user, bookmarkId, operation, call)` makes a change that a webhook will tell of. */
export function karakeepSurface({ as, wrote, ...options }) {
  const read = async (user, bookmarkId) => forFeatures(await (await as(user))("GET", `/bookmarks/${id(bookmarkId)}`));

  async function changeList(method, { listId, bookmarkId }, { user }) {
    const api = await as(user);
    const list = await api("GET", `/lists/${id(listId)}`);
    if (list.public || list.hasCollaborators || (list.userRole ?? "owner") !== "owner") throw new Error("Features can only change the user's private lists, and this one is shared");
    await api(method, `/lists/${id(listId)}/bookmarks/${id(bookmarkId)}`);
    return null;
  }

  return surface({
    name: "Karakeep",
    about: "Saves links, notes and files to read later. A bookmark is a link, a text or an asset (image or PDF). It has tags, can be in lists, and its text can be highlighted. Links are fetched and AI-tagged in the background after they're saved.",
    version: "1.0.0",
    schedule: true,
    capabilities: {
      "bookmarks.list": {
        label: "See your bookmarks",
        does: `List the user's bookmarks, newest first, 20 at a time unless you pass limit, at most 100. Pass at most one of tagId and listId, and neither with archived or favourited. Returns { bookmarks: [${BOOKMARK}], nextCursor }. Pass nextCursor as cursor for the next page; it's null on the last one.`,
        scope: "bookmarks:read",
        effect: "read",
        input: object({ archived: flag, favourited: flag, tagId: text, listId: text, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor }),
        run: async ({ tagId, listId, limit = 20, cursor, archived, favourited }, { user }) => {
          if ([tagId, listId, archived ?? favourited].filter((x) => x !== undefined).length > 1) throw new Error("Pass only one of tagId, listId, or archived and favourited");
          const path = tagId ? `/tags/${id(tagId)}/bookmarks` : listId ? `/lists/${id(listId)}/bookmarks` : "/bookmarks";
          const page = await (await as(user))("GET", path, { query: { archived, favourited, limit, cursor, includeContent: false } });
          return { bookmarks: page.bookmarks.map(forFeatures), nextCursor: page.nextCursor ?? null };
        },
      },
      "bookmarks.get": {
        label: "Read a bookmark and its text",
        does: `Read one bookmark. Returns ${BOOKMARK}, and with includeText also text: the start of the page's, note's or file's readable text.`,
        scope: "bookmarks:read",
        effect: "read",
        input: object({ bookmarkId: text, includeText: flag }, ["bookmarkId"]),
        run: async ({ bookmarkId, includeText }, { user }) => {
          const bookmark = await read(user, bookmarkId);
          if (!includeText) return bookmark;
          const { content } = await (await as(user))("GET", `/bookmarks/${id(bookmarkId)}/content`, { query: { format: "text" } });
          return { ...bookmark, text: content };
        },
      },
      "bookmarks.create": {
        label: "Save new bookmarks",
        does: `Save a link (pass url) or a text (pass text). Saving a link the user already has returns that bookmark. Returns ${BOOKMARK}.`,
        scope: "bookmarks:readwrite",
        input: object({ url: text, text, title: text, note: text, archived: flag, favourited: flag }),
        run: async ({ url, text, ...rest }, { user }) => {
          if ((url === undefined) === (text === undefined)) throw new Error("Pass either url or text");
          const body = { ...rest, source: "api", ...(url === undefined ? { type: "text", text } : { type: "link", url }) };
          return forFeatures(await wrote(user, null, "created", (api) => api("POST", "/bookmarks", { body })));
        },
      },
      "bookmarks.update": {
        label: "Change a bookmark's title, note, summary, archived or favourited",
        does: `Change a bookmark's title, note, summary, archived or favourited. Only the fields you pass change. Returns ${BOOKMARK}.`,
        scope: "bookmarks:readwrite",
        input: object({ bookmarkId: text, title: text, note: text, summary: text, archived: flag, favourited: flag }, ["bookmarkId"]),
        run: async ({ bookmarkId, ...body }, { user }) => {
          await wrote(user, bookmarkId, "edited", (api) => api("PATCH", `/bookmarks/${id(bookmarkId)}`, { body }));
          return read(user, bookmarkId);
        },
      },
      "bookmarks.updateTags": {
        label: "Add and remove tags on your bookmarks",
        does: `Attach and detach tags, by name. Tags that don't exist are created. Returns ${BOOKMARK}.`,
        scope: "bookmarks:readwrite",
        input: object({ bookmarkId: text, attach: names, detach: names }, ["bookmarkId"]),
        run: async ({ bookmarkId, attach = [], detach = [] }, { user }) => {
          for (const [method, tags] of [["POST", attach], ["DELETE", detach]]) {
            if (tags.length) await wrote(user, bookmarkId, "edited", (api) => api(method, `/bookmarks/${id(bookmarkId)}/tags`, { body: { tags: tags.map((tagName) => ({ tagName })) } }));
          }
          return read(user, bookmarkId);
        },
      },
      "bookmarks.delete": {
        label: "Delete a bookmark for good, with its highlights and files",
        does: "Delete a bookmark, its highlights and its files for good. Returns nothing.",
        scope: "bookmarks:readwrite",
        effect: "destructive",
        input: object({ bookmarkId: text }, ["bookmarkId"]),
        explain: async ({ bookmarkId }, { user }) => {
          const { title, url, createdAt } = await read(user, bookmarkId);
          return title ?? url ?? `A bookmark without a title, saved on ${createdAt.slice(0, 10)}`;
        },
        run: async ({ bookmarkId }, { user }) => {
          await wrote(user, bookmarkId, "deleted", (api) => api("DELETE", `/bookmarks/${id(bookmarkId)}`));
          return null;
        },
      },
      "tags.list": {
        label: "See your tags",
        does: "List the user's tags. Returns { tags: [{ id, name, numBookmarks }], nextPage }. Pass nextPage as page for more; it's null on the last one.",
        scope: "tags:read",
        effect: "read",
        input: object({ nameContains: text, page: cursor, limit: { type: "integer", minimum: 1, maximum: 200 } }),
        run: async ({ nameContains, page, limit = 100 }, { user }) => {
          const { tags, nextCursor } = await (await as(user))("GET", "/tags", { query: { nameContains, cursor: page, limit } });
          return { tags: tags.map(({ id, name, numBookmarks }) => ({ id, name, numBookmarks })), nextPage: nextCursor ?? null };
        },
      },
      "lists.list": {
        label: "See your lists",
        does: 'List the user\'s lists. Returns [{ id, name, description, icon, parentId, type: "manual" or "smart", shared }]. Features can\'t change what\'s in a shared list.',
        scope: "lists:read",
        effect: "read",
        run: async (_, { user }) => (await (await as(user))("GET", "/lists")).lists.map((l) => ({
          id: l.id, name: l.name, description: l.description ?? null, icon: l.icon, parentId: l.parentId, type: l.type,
          shared: Boolean(l.public || l.hasCollaborators || (l.userRole ?? "owner") !== "owner"),
        })),
      },
      "lists.addBookmark": {
        label: "Add bookmarks to your private lists",
        does: "Add a bookmark to one of the user's private manual lists. Returns nothing.",
        scope: "lists:readwrite",
        input: object({ listId: text, bookmarkId: text }, ["listId", "bookmarkId"]),
        run: (input, who) => changeList("PUT", input, who),
      },
      "lists.removeBookmark": {
        label: "Take bookmarks out of your private lists",
        does: "Take a bookmark out of one of the user's private manual lists. The bookmark itself stays. Returns nothing.",
        scope: "lists:readwrite",
        input: object({ listId: text, bookmarkId: text }, ["listId", "bookmarkId"]),
        run: (input, who) => changeList("DELETE", input, who),
      },
      "highlights.list": {
        label: "See your highlights",
        does: "List the user's highlights, newest first, or all those in one bookmark. Returns { highlights: [{ id, bookmarkId, text, note, color, createdAt }], nextCursor }.",
        scope: "highlights:read",
        effect: "read",
        input: object({ bookmarkId: text, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor }),
        run: async ({ bookmarkId, limit = 50, cursor }, { user }) => {
          const api = await as(user);
          const page = bookmarkId ? await api("GET", `/bookmarks/${id(bookmarkId)}/highlights`) : await api("GET", "/highlights", { query: { limit, cursor } });
          return {
            highlights: page.highlights.map(({ id, bookmarkId, text, note, color, createdAt }) => ({ id, bookmarkId, text, note, color, createdAt })),
            nextCursor: page.nextCursor ?? null,
          };
        },
      },
      "highlights.create": {
        label: "Highlight text in your bookmarks",
        does: "Highlight text in one of the user's bookmarks. The offsets count characters in its readable text. Returns { id }.",
        scope: "highlights:readwrite",
        input: object({ bookmarkId: text, startOffset: { type: "integer" }, endOffset: { type: "integer" }, text, note: { type: ["string", "null"] }, color: { enum: ["yellow", "red", "green", "blue"] } }, ["bookmarkId", "startOffset", "endOffset", "text"]),
        run: async (input, { user }) => ({ id: (await (await as(user))("POST", "/highlights", { body: { note: null, ...input } })).id }),
      },
    },
    events: {
      "bookmark.created": { label: "When you save a bookmark", means: "A new bookmark was saved. A link's page isn't fetched yet: use bookmark.crawled for its title and content. Payload: { bookmarkId }." },
      "bookmark.updated": { label: "When a bookmark changes", means: "A bookmark's title, note, summary, tags, archived or favourited state changed. Payload: { bookmarkId }." },
      "bookmark.crawled": { label: "When a link's page was fetched", means: "A link's page was fetched, so its title, description and text are ready. Payload: { bookmarkId }." },
      "bookmark.aiTagged": { label: "When AI tagged a bookmark", means: "AI tagging of a bookmark finished. Payload: { bookmarkId }." },
      "bookmark.deleted": { label: "When you delete a bookmark", means: "The user deleted a bookmark. It can't be read any more. Payload: { bookmarkId }." },
    },
    ...options,
  });
}
