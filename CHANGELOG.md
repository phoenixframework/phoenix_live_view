# Changelog for v1.3

### Changed

- `phx:undo-lock` and `phx:undo-loading` are now dispatched after the reply of the server updated the page. Links with `patch` are an exception, their events still come first.
- `JS.push/3` with the `:loading` option only adds loading classes to elements of other LiveViews. Previously, it also stopped updates to them until the server replied.
- Hooks and nested LiveViews that move into a locked element are destroyed, and mounted again when the lock is released. A locked element is waiting for the server to reply to an event.

### Bug fixes

- Start nested LiveViews again if an element with several of them was removed and added again.
- Recover forms if `phx-target` matches the root of the LiveView or nothing. Previously, the LiveView did not finish joining.
- `lockComplete` and `loadingComplete` of `phx:push` events no longer resolve when only an element inside is released.
- Restore forms that wait for a reply of another LiveView when that LiveView joins again.
- Handle replies in their order if one of them waits for a transition.
- Apply updates in their order if the server sends a `push_patch` while a link with `patch` waits for its reply. Previously, older updates could replace newer ones or raise an error.
- Fix LiveComponents and rows that are empty or lost when they move to another stream in the same update.
- Keep elements that are added again while a `phx-remove` transition runs. Previously, they were removed when the transition ended.
- Remove the content of a portal if `phx-remove` removes an element that contains its source. Previously, it stayed until the next update.
- Run `phx-remove` only once if the page updates during the transition.
- Fix empty LiveComponents that were updated while they were not on the page.
- Fix lost updates, duplicate IDs and a wrong order of stream items when elements, streams or LiveComponents change in an element that waits for the server to reply to an event.
- Keep the content, streams and hooks of a LiveComponent that moves between a `Phoenix.Component.portal/1` and another part of the page in the same update. Previously, the component was empty or lost its stream items.

## v1.2

The CHANGELOG for v1.2 releases can be found [in the v1.2 branch](https://github.com/phoenixframework/phoenix_live_view/blob/v1.2/CHANGELOG.md).
