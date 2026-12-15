# Changelog for v1.2

## Colocated CSS

LiveView v1.2 introduces colocated CSS to allow writing CSS rules in the same file as your regular component code.

To use colocated CSS, you need to implement the `Phoenix.LiveView.ColocatedCSS` behaviour. See the module documentation for more details.
It also includes instructions for configuring `:tailwind` to bundle colocated CSS.

Then, you can define it similar to how you would define a colocated hook or `Phoenix.LiveView.ColocatedJS`:

```elixir
def table(assigns) do
  ~H"""
  <style :type={MyAppWeb.ColocatedCSS}>
    thead color: {
      ...;
    }
    tbody, tr:hover {
      ...
    }
  </style>
  <table>...</table>
  """
end
```

## Formatting script and style tags

The `Phoenix.LiveView.HTMLFormatter.TagFormatter` behaviour allows you to format
`<script>` and `<style>` tags with third party tooling when running `mix format`,
especially useful if your project uses colocated assets.

The module documentation contains an example using [prettier](https://prettier.io/), which we also
use [in the LiveView repository itself](https://github.com/phoenixframework/phoenix_live_view/blob/main/lib/prettier.ex).

## Encoding JS commands to JSON

`Phoenix.LiveView.JS` structs can now be encoded to JSON for usage in `push_event`. So now you can do

```elixir
push_event(socket, "highlight", %{toggle: JS.toggle_class(...)})
```

```javascript
// some hook
this.handleEvent("highlight", ({ toggle }) => {
  this.js().execJS(this.el, toggle);
});
```

while in the past you'd have to render the command in an element attribute and
then refer back to it in your hook.

LiveView implements `JSON.Encoder` and `Jason.Encoder` automatically. If you use a different
library, you can invoke `JS.to_encodable/1` manually.

## Opting out of debug annotations

You can now opt out of HEEx debug annotations for specific modules by setting

```elixir
@debug_heex_annotations false
@debug_attributes false
```

as module attributes in the module that defines your HEEx template. The module
attributes override the application configuration:

```elixir
config :phoenix_live_view,
  debug_heex_annotations: true
  debug_attributes: true
```

This is useful if you render some templates for different purposes like email
where the comments and attributes LiveView adds for debugging in development are
a problem.

Here's an example that shows the debug annotations:

```html
<!-- @caller lib/demo_web/live/posts_live/index.ex:19 (demo) -->
<!-- <DemoWeb.CoreComponents.table> lib/demo_web/components/core_components.ex:362 (demo) -->
<table data-phx-loc="363" class="table table-zebra">
  <thead data-phx-loc="364">
    <tr data-phx-loc="365">
      <th data-phx-loc="366">Title</th>
      <th data-phx-loc="367">
        <span data-phx-loc="368" class="sr-only">Actions</span>
      </th>
    </tr>
  </thead>
  ...
```

The comments can be disabled with `debug_heex_annotations` and the `data-phx-loc` attributes with `debug_attributes`.

## Granular configuration for test warnings

LiveView includes some built in checks that run on the DOM when testing. For example,
tests will raise an exception if a duplicate ID is detected. We added a new check for forms
with `phx-change` but missing `id` attribute, because without an `id` [form recovery](https://phoenix-live-view.hexdocs.pm/form-bindings.html#recovery-following-crashes-or-disconnects)
does not work. Since the severity of that check is different compared to a duplicate ID,
LiveView now allows you to configure what should happen for each check:

```elixir
config :phoenix_live_view, :test_warnings,
  duplicate_id: :warn, # one of :warn, :raise, :ignore
  ...
```

By default, a form without an ID will now emit a warning. You can opt out of this check per form
by setting `phx-ignore-missing-id` or disable it globally with the `:missing_form_id` warning option.

See the module documentation or `Phoenix.LiveViewTest` for more information.

## v1.2.18 (2026-12-15)

### Bug fixes

* Fix a component being destroyed although the server re-rendered it while it was being removed ([#4546](https://github.com/phoenixframework/phoenix_live_view/pull/4546))
  This is the same bug fixed in the previous release, reached through a different path.

## v1.2.17 (2026-12-14)

### Security fixes

* [CVE-2026-147458](https://github.com/phoenixframework/phoenix_live_view/security/advisories/GHSA-2q9v-377w-w77r): Fix LiveView joins accepting a static token in place of the session token, and the other way around
* [CVE-2026-144882](https://github.com/phoenixframework/phoenix_live_view/security/advisories/GHSA-f9gv-6744-g3xg): Fix LiveView joins accepting a client-provided `sticky` flag, which kept a non-sticky LiveView running after navigation
* [CVE-2026-134907](https://cna.erlef.org/cves/CVE-2026-134907.html): Fix quadratic time and unbounded memory use when a client registers many upload entries

### Bug fixes

* Clean up LiveComponents when the whole template changes ([#4471](https://github.com/phoenixframework/phoenix_live_view/pull/4471))
* Fix stale nested clones overwriting focused inputs on unlock ([#4513](https://github.com/phoenixframework/phoenix_live_view/pull/4513))
* Refresh the history id of the main LiveView after a reload ([#4510](https://github.com/phoenixframework/phoenix_live_view/pull/4510))
* Handle a `nil` redirect or url on LiveView join instead of crashing ([#4516](https://github.com/phoenixframework/phoenix_live_view/pull/4516))
* Reject signed tokens of the wrong type in the reload status cookie and the upload channel instead of crashing
* Fix multiple issues in the HTML formatter ([#4539](https://github.com/phoenixframework/phoenix_live_view/pull/4539))
* Fix a component being destroyed although the server re-rendered it while it was being removed ([#4545](https://github.com/phoenixframework/phoenix_live_view/pull/4545))

### Enhancements

* Don't log the session in `Phoenix.LiveView.Logger`
* Sort changed assign keys so compiled templates are deterministic ([#4511](https://github.com/phoenixframework/phoenix_live_view/pull/4511))
* Avoid parsing the join HTML three times ([#4508](https://github.com/phoenixframework/phoenix_live_view/pull/4508))

## v1.2.16 (2026-12-09)

### Security fixes

* [CVE-2026-144442](https://github.com/phoenixframework/phoenix_live_view/security/advisories/GHSA-j3px-pm98-mpw3): Fix improper validation of tag names in `Phoenix.Component.dynamic_tag/1`

## v1.2.15 (2026-11-21)

This release contains the same code as 1.2.14, but it fixes the generated client type declarations missing in the previous version.

## v1.2.14 (2026-11-20)

### Security fixes

* [CVE-2026-126334](https://github.com/phoenixframework/phoenix_live_view/security/advisories/GHSA-v4p7-3pm2-wq6c): Fix a LiveView manually joined without a `url` skipping its `live_session`'s `on_mount` hooks

### Bug fixes

* Revert cancelled popstate navigation by the traversed distance ([#4476](https://github.com/phoenixframework/phoenix_live_view/pull/4476))
* Only call handle_params/3 on patch if it's defined, raising if nothing handles params ([#4487](https://github.com/phoenixframework/phoenix_live_view/pull/4487))
* Refuse joins whose url has no host instead of crashing ([#4490](https://github.com/phoenixframework/phoenix_live_view/pull/4490))

### Enhancements

* Store component call file relative to cwd ([#4489](https://github.com/phoenixframework/phoenix_live_view/pull/4489))
* Resolve relative links in JS commands ([#4491](https://github.com/phoenixframework/phoenix_live_view/pull/4491))

## v1.2.13 (2026-10-20)

### Bug fixes

* Handle file reader upload error ([#4449](https://github.com/phoenixframework/phoenix_live_view/pull/4449))
* Fix updates inside a hooked `<svg>` element ([#4456](https://github.com/phoenixframework/phoenix_live_view/issues/4456))
* Fix unload for submitter `formtarget` ([#4453](https://github.com/phoenixframework/phoenix_live_view/pull/4453))
* Wait for all ancestor looks before auto upload ([#4454](https://github.com/phoenixframework/phoenix_live_view/pull/4454))
* Fix form recovery completion ordering ([#4451](https://github.com/phoenixframework/phoenix_live_view/pull/4451))
* Handle chunk push timeouts in uploads ([#4452](https://github.com/phoenixframework/phoenix_live_view/pull/4452))
* Respect live link target and download attributes on child clicks ([#4466](https://github.com/phoenixframework/phoenix_live_view/pull/4466))
* Complete errored uploads and release form loading refs ([#4468](https://github.com/phoenixframework/phoenix_live_view/pull/4468))
* Clear pending disconnected timer before scheduling another ([#4464](https://github.com/phoenixframework/phoenix_live_view/pull/4464))
* Clear reload status cookie on next request ([#4475](https://github.com/phoenixframework/phoenix_live_view/pull/4475))
* Only retry focus if it did not move ([#4480](https://github.com/phoenixframework/phoenix_live_view/pull/4480))

### Enhancements

* Handle outdated or dangling symlinks for colocated assets ([#4450](https://github.com/phoenixframework/phoenix_live_view/pull/4450))
* Forward LiveView socket options to use Phoenix.Socket ([#4470](https://github.com/phoenixframework/phoenix_live_view/pull/4470))
* Add diagnostic for blocked upload submits ([#4472](https://github.com/phoenixframework/phoenix_live_view/pull/4472))
* Document that onDocumentPatch must call start in order ([#4462](https://github.com/phoenixframework/phoenix_live_view/pull/4462))
* Only mark global attributes as changed when they change ([#4478](https://github.com/phoenixframework/phoenix_live_view/pull/4478))

## v1.2.12 (2026-09-16)

### Bug fixes

* Prevent a hook's `disconnected` method from being called again when already disconnected ([#4430](https://github.com/phoenixframework/phoenix_live_view/pull/4430))
* Avoid mutating JS push options ([#4431](https://github.com/phoenixframework/phoenix_live_view/pull/4431))
* Handle falsy keys in assign_async validation ([#4428](https://github.com/phoenixframework/phoenix_live_view/issues/4428))
* Prevent flaky tests due to async pid collection timeout ([#4425](https://github.com/phoenixframework/phoenix_live_view/pull/4425))
* Preserve caret position for additional input types ([#4436](https://github.com/phoenixframework/phoenix_live_view/pull/4436))
* Prevent crash in LiveViewTest when keyed comprehension entry is moved and changed in the same patch ([#4440](https://github.com/phoenixframework/phoenix_live_view/pull/4440))
* Preserve namespace for portal targets ([#4437](https://github.com/phoenixframework/phoenix_live_view/pull/4437))
* Fix teleported elements sometimes not rendering on reset ([#4445](https://github.com/phoenixframework/phoenix_live_view/pull/4445))
* Fix lock handling for LiveComponents in nested LiveViews ([#4444](https://github.com/phoenixframework/phoenix_live_view/issues/4444))

### Enhancements

* Removed the IE11 section from the README. It was outdated since before LiveView 1.0 was released.

## v1.2.11 (2026-08-27)

### Bug fixes

* Ensure stale diffs are discarded when view rejoins before the initial join succeeds ([#4405](https://github.com/phoenixframework/phoenix_live_view/pull/4405))
* Ensure a LiveComponent's async tasks are cancelled when it is removed ([#4401](https://github.com/phoenixframework/phoenix_live_view/pull/4401))
* Ensure formatter does not migrate expressions that close early ([#4409](https://github.com/phoenixframework/phoenix_live_view/issues/4409))

## v1.2.10 (2026-08-20)

### Bug fixes

* Preserve `onReply` exceptions in hook `pushEvent` / `pushEventTo` ([#4381](https://github.com/phoenixframework/phoenix_live_view/pull/4381))
* Handle writer errors like other upload entry errors ([#4370](https://github.com/phoenixframework/phoenix_live_view/pull/4370))
* Cancel scheduled submit when auto upload is invalid ([#3391](https://github.com/phoenixframework/phoenix_live_view/issues/3391))
* Fix max_entries not working properly with auto uploads ([#2835](https://github.com/phoenixframework/phoenix_live_view/issues/2835))
* Fix testing file uploads with multiple entries ([#3480](https://github.com/phoenixframework/phoenix_live_view/issues/3480))
* Remove native input required attribute when LiveView tracks uploads ([#4377](https://github.com/phoenixframework/phoenix_live_view/pull/4377))
* Accept new drops afrer too_many_files with max_entries 1 ([#3368](https://github.com/phoenixframework/phoenix_live_view/issues/3368))
* Fix runtime hook added node tracking ([#4387](https://github.com/phoenixframework/phoenix_live_view/pull/4387))
* Preserve zero-duration JS transitions ([#4385](https://github.com/phoenixframework/phoenix_live_view/pull/4385))
* Cancel submit in `EntryUploader.error` ([#4382](https://github.com/phoenixframework/phoenix_live_view/issues/4382))
* Cancel infinite scroll throttle timers on destroy ([#4384](https://github.com/phoenixframework/phoenix_live_view/pull/4384))
* Clear focus stack entries on view teardown ([#4386](https://github.com/phoenixframework/phoenix_live_view/pull/4386))
* Fix join completion for empty recovery markup ([#4390](https://github.com/phoenixframework/phoenix_live_view/pull/4390))
* Fix missing return after child join failure ([#4391](https://github.com/phoenixframework/phoenix_live_view/pull/4391))
* Stop page loading when pushes fail ([#4392](https://github.com/phoenixframework/phoenix_live_view/pull/4392))
* Ensure external metadata failures are reported consistently ([#4397](https://github.com/phoenixframework/phoenix_live_view/pull/4397))

### Enhancements

* Mark morphdom as dev dependency, as it is already included in the bundle
* Allow dynamically updating phx-hook attribute ([#4153](https://github.com/phoenixframework/phoenix_live_view/pull/4153))
* Allow external uploads to be notified on cancel ([#4395](https://github.com/phoenixframework/phoenix_live_view/pull/4395))
* Pass `toEl` to hook `beforeUpdate` ([#3616](https://github.com/phoenixframework/phoenix_live_view/pull/3616))
* Improve error message when attributes have been defined after an embedded template ([#4396](https://github.com/phoenixframework/phoenix_live_view/pull/4396))
* Add `Phoenix.LiveView.navigation_type/2` ([#4393](https://github.com/phoenixframework/phoenix_live_view/pull/4393))
* Cancel external uploads when navigating away ([#4398](https://github.com/phoenixframework/phoenix_live_view/pull/4398))
* Allow to opt out of phx-remove cascade on navigation ([#4394](https://github.com/phoenixframework/phoenix_live_view/pull/4394))
* Make `phx-drop-target-active` more reliable ([#4399](https://github.com/phoenixframework/phoenix_live_view/pull/4399))

## v1.2.9 (2026-08-10)

### Security fixes

* [CVE-2026-64941](https://github.com/phoenixframework/phoenix_live_view/security/advisories/GHSA-36m4-rm57-3prf): Fix open redirect in `redirect/2` via ASCII tab, LF and CR

### Bug fixes

* Fix live components being wrongly destroyed in some rare cases ([#4350](https://github.com/phoenixframework/phoenix_live_view/issues/4350))
* Ensure parent navigation succeeds with a blocked child ([#4359](https://github.com/phoenixframework/phoenix_live_view/issues/4359))

### Enhancements

* Add internal debug tooling to customize clientside rendering ([#4364](https://github.com/phoenixframework/phoenix_live_view/pull/4364))

## v1.2.8 (2026-07-27)

### Enhancements

* Allow cancelling client-side navigation ([#4332](https://github.com/phoenixframework/phoenix_live_view/pull/4332))
  You can now listen for the `phx:before-navigate` event and call `event.preventDefault()` to cancel the navigation synchronously.
  This is mostly useful to prevent a "do you really want to leave" scenario when a user has unsaved changes, combined with a `beforeunload` listener.
* Sign LiveView upload tokens as `:local` to avoid node names being included in the token
* Ensure async tasks exit gracefully in LiveView tests ([#4348](https://github.com/phoenixframework/phoenix_live_view/pull/4348))
* Allow opting focused form elements into DOM patching ([#4339](https://github.com/phoenixframework/phoenix_live_view/pull/4339))

### Bug fixes

* Fix server close handler not being reattached after a manual disconnect + connect ([#4341](https://github.com/phoenixframework/phoenix_live_view/pull/4341))
* Fix `detail.lock()` promise in `phx:push` event never resolving ([#4351](https://github.com/phoenixframework/phoenix_live_view/issues/4351))
* Fix live components not being correctly patched when changing their DOM ID ([#4338](https://github.com/phoenixframework/phoenix_live_view/pull/4338))
* Gracefully handle missing upload refs ([#4354](https://github.com/phoenixframework/phoenix_live_view/pull/4354))

## v1.2.7 (2026-07-13)

### Security fixes

* [CVE-2026-58228](https://github.com/phoenixframework/phoenix_live_view/security/advisories/GHSA-5cgh-g58j-m9cq): Fix scheme validation bypass in `Phoenix.LiveView.Utils`

## v1.2.6 (2026-07-07)

### Bug fixes

* Fix HTMLFormatter inserting extra characters in template with multi-codepoint emojis ([#4321](https://github.com/phoenixframework/phoenix_live_view/issues/4321))

## v1.2.5 (2026-06-30)

### Enhancements

* Ensure `Phoenix.LiveView.TagEngine`'s `EEx.Engine` deprecation warning includes file and line information
* Ensure a failing custom UploadWriter does not crash the LiveView process ([#4320](https://github.com/phoenixframework/phoenix_live_view/pull/4320))

## v1.2.4 (2026-06-29)

### Bug fixes

* Only warn about missing form ID when recovery actually applies ([#4315](https://github.com/phoenixframework/phoenix_live_view/pull/4315))
* Add common img attributes to `live_img_preview/1` that were missing after cleaning the global attribute list in 1.2.0 ([#4316](https://github.com/phoenixframework/phoenix_live_view/issues/4316))
* Fix colocated CSS attributes being dropped if using colocated JS in the same component ([#4319](https://github.com/phoenixframework/phoenix_live_view/pull/4319))

## v1.2.3 (2026-06-12)

This is a followup release to v1.2.2 that fixes the TypeScript declaration files being in the wrong subfolder.
Again, it does not contain any changes to the Elixir or JavaScript code itself.

## v1.2.2 (2026-06-12)

This release fixes the [npm package](https://www.npmjs.com/package/phoenix_live_view) missing the TypeScript declaration files.
It does not contain any changes to the Elixir or JavaScript code itself, except small documentation improvements.

## v1.2.1 (2026-06-11)

### Bug fixes

* Fix stale events from the previous LiveView being sent to the new LiveView after a live redirect ([#4291](https://github.com/phoenixframework/phoenix_live_view/pull/4291))

## v1.2.0 (2026-06-10) 🚀

### Enhancements

* Support events pushed when connected mount redirects ([#4269](https://github.com/phoenixframework/phoenix_live_view/issues/4269))

### Bug fixes

* Ensure for comprehensions in HEEx use deterministic variables
* Ensure `connect_params` are kept when following redirects in LiveViewTest ([#4005](https://github.com/phoenixframework/phoenix_live_view/issues/4005))
* Ensure exceptions during LiveComponent renders are emitted as `:telemetry` event ([#4258](https://github.com/phoenixframework/phoenix_live_view/issues/4258))
* Fix whitespace handling of EEx nodes in HEEx compiler ([#4277](https://github.com/phoenixframework/phoenix_live_view/pull/4277))

## v1.2.0-rc.3 (2026-05-29)

### Enhancements

* Add [official documentation for the JavaScript client](https://phoenix-live-view.hexdocs.pm/1.2.0-rc.3/js/)
* Validate URL scheme in `push_patch` / `push_navigate`, `JS.patch` / `JS.navigate`, and clientside `js().patch` / `js().navigate` ([#4250](https://github.com/phoenixframework/phoenix_live_view/pull/4250))

### Bug fixes

* Fix nested assign change tracking ([#4225](https://github.com/phoenixframework/phoenix_live_view/pull/4225))
* Ensure `Phoenix.LiveViewTest.live_redirect/2` properly passes the URI as a string in `handle_params` ([#4247](https://github.com/phoenixframework/phoenix_live_view/pull/4247))

## v1.2.0-rc.2 (2026-05-05)

### Bug fixes

* Ensure internal phx-viewport hook does not crash on update if no scroll container is used ([#4214](https://github.com/phoenixframework/phoenix_live_view/issues/4214))

## v1.2.0-rc.1 (2026-05-04)

### Enhancements

* Align `Phoenix.Component` global attributes list with [reference list from MDN](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Global_attributes) ([#4207](https://github.com/phoenixframework/phoenix_live_view/pull/4207)). If you relied on one of the removed attributes, use the `include` option instead. For example:
  ```elixir
  attr :rest, :global, include: ~w(width height)
  ```
* Allow setting `id` attributes clientside for accessibility with `this.js().setAttribute()` ([#4146](https://github.com/phoenixframework/phoenix_live_view/pull/4146))
* Export `getFileURLForUpload` helper ([#4206](https://github.com/phoenixframework/phoenix_live_view/pull/4206))
* Use `moveBefore` if available when reordering stream items ([#4212](https://github.com/phoenixframework/phoenix_live_view/issues/4212))

### Bug fixes

* Handle locks on skipped nodes ([#4209](https://github.com/phoenixframework/phoenix_live_view/issues/4209))

## v1.2.0-rc.0 (2026-04-23)

### Enhancements

* Add `Phoenix.LiveView.ColocatedCSS`
* Deprecate the `:colocated_js` configuration in favor of `:colocated_assets`
* Add `phx-no-unused-field` to prevent sending `_unused` parameters to the server ([#3577](https://github.com/phoenixframework/phoenix_live_view/issues/3577))
* Add `Phoenix.LiveView.JS.to_encodable/1` pushing JS commands via events ([#4060](https://github.com/phoenixframework/phoenix_live_view/pull/4060))
  * `%JS{}` now also implements the `JSON.Encoder` and `Jason.Encoder` protocols
* HTMLFormatter: Better preserve whitespace around tags and inside inline elements ([#3718](https://github.com/phoenixframework/phoenix_live_view/issues/3718))
* HEEx: Allow to opt out of debug annotations for a module ([#4119](https://github.com/phoenixframework/phoenix_live_view/pull/4119))
* HEEx: warn when missing a space between attributes ([#3999](https://github.com/phoenixframework/phoenix_live_view/issues/3999))
* HTMLFormatter: Add `TagFormatter` behaviour for formatting `<style>` and `<script>` tags ([#4140](https://github.com/phoenixframework/phoenix_live_view/pull/4140))
* Add configuration option for `:test_warnings` and warn for forms without an ID by default ([#4128](https://github.com/phoenixframework/phoenix_live_view/pull/4128))
* Performance optimizations in diffing hot path (Thank you [@preciz](https://github.com/preciz)!)

## v1.1

The CHANGELOG for v1.1 releases can be found [in the v1.1 branch](https://github.com/phoenixframework/phoenix_live_view/blob/v1.1/CHANGELOG.md).
