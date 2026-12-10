defmodule Phoenix.LiveView.LayoutTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest

  import Phoenix.LiveViewTest
  alias Phoenix.LiveViewTest.Support.{Endpoint, LayoutView}

  @endpoint Endpoint

  setup config do
    {:ok,
     conn: Plug.Test.init_test_session(Phoenix.ConnTest.build_conn(), config[:session] || %{})}
  end

  test "uses dead layout from router", %{conn: conn} do
    assert_raise ArgumentError,
                 ~r"no \"unknown_template\" html template defined for UnknownView",
                 fn -> live(conn, "/bad_layout") end

    {:ok, _, _} = live(conn, "/layout")
  end

  test "is picked from config on use", %{conn: conn} do
    {:ok, view, html} = live(conn, "/layout")
    assert html =~ ~r|LAYOUT<div[^>]+>LIVELAYOUTSTART\-123\-The value is: 123\-LIVELAYOUTEND|

    assert render_click(view, :double) ==
             "LIVELAYOUTSTART-246-The value is: 246-LIVELAYOUTEND\n"
  end

  test "is picked from config on use on first render", %{conn: conn} do
    conn = get(conn, "/layout")

    assert html_response(conn, 200) =~
             ~r|LAYOUT<div[^>]+>LIVELAYOUTSTART\-123\-The value is: 123\-LIVELAYOUTEND|
  end

  @tag session: %{live_layout: {LayoutView, :live_override}}
  test "is picked from config on mount when given a layout", %{conn: conn} do
    {:ok, view, html} = live(conn, "/layout")

    assert html =~
             ~r|LAYOUT<div[^>]+>LIVEOVERRIDESTART\-123\-The value is: 123\-LIVEOVERRIDEEND|

    assert render_click(view, :double) ==
             "LIVEOVERRIDESTART-246-The value is: 246-LIVEOVERRIDEEND\n"
  end

  @tag session: %{live_layout: false}
  test "is picked from config on mount when given false", %{conn: conn} do
    {:ok, view, html} = live(conn, "/layout")
    assert html =~ "The value is: 123</div>"
    assert render_click(view, :double) == "The value is: 246"
  end

  test "is not picked from config on use for child live views", %{conn: conn} do
    assert get(conn, "/parent_layout") |> html_response(200) =~
             "The value is: 123</div>"

    {:ok, _view, html} = live(conn, "/parent_layout")
    assert html =~ "The value is: 123</div>"
  end

  @tag session: %{live_layout: {LayoutView, :live_override}}
  test "is picked from config on mount even on child live views", %{conn: conn} do
    assert get(conn, "/parent_layout") |> html_response(200) =~
             ~r|<div[^>]+>LIVEOVERRIDESTART\-123\-The value is: 123\-LIVEOVERRIDEEND|

    {:ok, _view, html} = live(conn, "/parent_layout")

    assert html =~
             ~r|<div[^>]+>LIVEOVERRIDESTART\-123\-The value is: 123\-LIVEOVERRIDEEND|
  end

  test "uses root page title on first render", %{conn: conn} do
    {:ok, view, _html} = live(conn, "/styled-elements")
    assert page_title(view) == "Styled"

    {:ok, view, _html} = live(conn, "/styled-elements")
    render_click(view, "#live-push-patch-button")
    assert page_title(view) == "Styled"

    {:ok, no_title_tag_view, _html} = live(conn, "/parent_layout")
    assert page_title(no_title_tag_view) == nil
  end

  defmodule RootSideHook do
    def on_mount(:track, _params, _session, socket) do
      send(self(), {:root_side_hook, socket.view})
      {:cont, socket}
    end
  end

  defmodule RootSideSessionLayout do
    use Phoenix.Component
    def app(assigns), do: ~H"<section>{@inner_content}</section>"
  end

  defmodule RootSideLive do
    use Phoenix.LiveView

    def mount(_params, _session, socket) do
      send(self(), {:root_side_layout, socket.private[:live_layout]})
      {:ok, socket}
    end

    def render(assigns), do: ~H"<span>side</span>"
  end

  defmodule RootSideMainLive do
    use Phoenix.LiveView
    def mount(_params, _session, socket), do: {:ok, socket}
    def render(assigns), do: ~H"<span>main</span>"
  end

  defmodule RootSideLayout do
    use Phoenix.Component

    def root(assigns) do
      ~H"""
      <aside>{live_render(@conn, RootSideLive)}</aside>
      <div id="same-view">{live_render(@conn, RootSideMainLive)}</div>
      {@inner_content}
      """
    end
  end

  test "live_render(@conn, view) in a root layout does not inherit live_session", %{conn: conn} do
    router = Phoenix.LiveViewTest.Support.Router
    %{mount: on_mount} = Phoenix.LiveView.Lifecycle.build([{RootSideHook, :track}])

    live_session = %{
      name: :auth,
      extra: %{on_mount: on_mount, layout: {RootSideSessionLayout, :app}}
    }

    conn =
      conn
      |> Plug.Conn.put_private(:phoenix_endpoint, Endpoint)
      |> Plug.Conn.put_private(
        :phoenix_live_view,
        {RootSideMainLive, [router: router], live_session}
      )
      |> Phoenix.Controller.put_root_layout(html: {RootSideLayout, :root})
      |> Phoenix.LiveView.Plug.call(RootSideMainLive)

    assert conn.status == 200
    assert_received {:root_side_hook, RootSideMainLive}
    refute_received {:root_side_hook, RootSideLive}
    refute_received {:root_side_hook, RootSideMainLive}
    assert_received {:root_side_layout, nil}

    {_doc, tree} = Phoenix.LiveViewTest.DOM.parse_document(conn.resp_body)

    tokens =
      for {_id, sess, _static} <- Phoenix.LiveViewTest.TreeDOM.find_live_views(tree) do
        {:ok, data} = Phoenix.LiveView.Static.verify_token(Endpoint, sess)
        {data.view, data.router, data.live_session_name}
      end

    assert {RootSideMainLive, router, :auth} in tokens
    assert {RootSideMainLive, nil, nil} in tokens
    assert {RootSideLive, nil, nil} in tokens
  end
end
