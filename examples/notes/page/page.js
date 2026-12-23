// Ana's notes, read again whenever a feature may have changed them.
const list = document.querySelector("#notes");
async function show() {
  const notes = await (await fetch("/notes")).json();
  list.replaceChildren(...notes.map(({ title, body }) => {
    const item = document.createElement("li");
    const name = document.createElement("strong");
    name.textContent = title;
    item.append(name, body);
    return item;
  }));
}
document.addEventListener("graft-change", show);
show();
