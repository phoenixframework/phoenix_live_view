# Changelog for v1.3

### Bug fixes

- Recover forms if `phx-target` matches the root of the LiveView or nothing. Previously, the LiveView did not finish joining.
- Fix empty LiveComponents that were updated while they were not on the page.
- Handle replies in their order if one of them waits for a transition.
- Keep elements that are added again while a `phx-remove` transition runs. Previously, they were removed when the transition ended.
- Run `phx-remove` only once if the page updates during the transition.
- Start nested LiveViews again if an element with several of them was removed and added again.
- Fix LiveComponents and rows that are empty or lost when they move to another stream in the same update.
- Remove the content of a portal if `phx-remove` removes an element that contains its source. Previously, it stayed until the next update.
- Keep the content, streams and hooks of a LiveComponent that moves between a `Phoenix.Component.portal/1` and another part of the page in the same update. Previously, the component was empty or lost its stream items.

## v1.2

The CHANGELOG for v1.2 releases can be found [in the v1.2 branch](https://github.com/phoenixframework/phoenix_live_view/blob/v1.2/CHANGELOG.md).
