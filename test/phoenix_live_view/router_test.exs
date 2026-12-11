defmodule Phoenix.LiveView.RouterTest do
  use ExUnit.Case, async: true
  import Phoenix.ConnTest
  import Phoenix.LiveViewTest

  alias Phoenix.ChannelTest
  alias Phoenix.LiveView.{Channel, Route, Session, Socket}
  alias Phoenix.LiveViewTest.{DOM, TreeDOM}
  alias Phoenix.LiveViewTest.Support.{Endpoint, DashboardLive}
  alias Phoenix.LiveViewTest.Support.Router.Helpers, as: Routes

  require ChannelTest

  @endpoint Endpoint

  def verified_session(html) do
    [{id, session_token, static_token} | _] =
      html |> DOM.parse_document() |> elem(1) |> TreeDOM.find_live_views()

    {:ok, live_session} =
      Session.verify_session(@endpoint, "lv:#{id}", session_token, static_token)

    live_session.session
  end

  setup config do
    conn = Plug.Test.init_test_session(build_conn(), config[:plug_session] || %{})
    {:ok, conn: conn}
  end

  test "routing at root", %{conn: conn} do
    {:ok, _view, html} = live(conn, "/")
    assert html =~ ~r/<article[^>]*class="thermo"[^>]*>/
  end

  test "routing with empty session", %{conn: conn} do
    conn = get(conn, "/router/thermo_defaults/123")
    assert conn.resp_body =~ ~s()
  end

  @tag plug_session: %{user_id: "chris"}
  test "routing with custom session", %{conn: conn} do
    conn = get(conn, "/router/thermo_session/123")
    assert conn.resp_body =~ ~s(session: %{"user_id" => "chris"})
  end

  test "routing with module container", %{conn: conn} do
    conn = get(conn, "/thermo")
    assert conn.resp_body =~ ~r/<article[^>]*class="thermo"[^>]*>/
  end

  test "routing with container", %{conn: conn} do
    conn = get(conn, "/router/thermo_container/123")

    assert conn.resp_body =~
             ~r/<span[^>]*class="Phoenix.LiveViewTest.Support.DashboardLive"[^>]*style="flex-grow">/
  end

  test "live non-action helpers", %{conn: conn} do
    assert Routes.live_path(conn, DashboardLive, 1) == "/router/thermo_defaults/1"
    assert Routes.custom_live_path(conn, DashboardLive, 1) == "/router/thermo_session/custom/1"
  end

  test "live action helpers", %{conn: conn} do
    assert Routes.foo_bar_path(conn, :index) == "/router/foobarbaz"
    assert Routes.foo_bar_index_path(conn, :index) == "/router/foobarbaz/index"
    assert Routes.foo_bar_index_path(conn, :show) == "/router/foobarbaz/show"
    assert Routes.foo_bar_nested_index_path(conn, :index) == "/router/foobarbaz/nested/index"
    assert Routes.foo_bar_nested_index_path(conn, :show) == "/router/foobarbaz/nested/show"
    assert Routes.custom_foo_bar_path(conn, :index) == "/router/foobarbaz/custom"
    assert Routes.nested_module_path(conn, :action) == "/router/foobarbaz/with_live"
    assert Routes.custom_route_path(conn, :index) == "/router/foobarbaz/nosuffix"
  end

  test "user-defined metadata is available inside of metadata key" do
    assert Phoenix.LiveViewTest.Support.Router
           |> Phoenix.Router.route_info("GET", "/thermo-with-metadata", nil)
           |> Map.get(:route_name) == "opts"
  end

  describe "live_session" do
    test "a routed LiveView rejects a join without a URL", %{conn: conn} do
      html = conn |> get("/lifecycle/mount-mods") |> html_response(200)
      {_document, tree} = DOM.parse_document(html)
      [{id, session_token, static_token}] = TreeDOM.find_live_views(tree)

      assert {:ok, socket} = ChannelTest.connect(Socket, %{}, connect_info: %{session: %{}})

      assert {:error, %{reason: "unauthorized"}} =
               ChannelTest.join(socket, Channel, "lv:#{id}", %{
                 "session" => session_token,
                 "static" => static_token,
                 "params" => %{}
               })
    end

    test "a routed LiveView treats a nil redirect as absent", %{conn: conn} do
      html = conn |> get("/lifecycle/mount-mods") |> html_response(200)
      {_document, tree} = DOM.parse_document(html)
      [{id, session_token, static_token}] = TreeDOM.find_live_views(tree)

      assert {:ok, socket} = ChannelTest.connect(Socket, %{}, connect_info: %{session: %{}})

      sup =
        case socket do
          %Phoenix.Socket{private: %{phoenix_test_supervisor: sup}} -> sup
          %Phoenix.Socket{transport: {ChannelTest, sup}} -> sup
        end

      message = %Phoenix.Socket.Message{
        event: "phx_join",
        topic: "lv:#{id}",
        ref: System.unique_integer([:positive]),
        payload: %{
          "session" => session_token,
          "static" => static_token,
          "url" => "http://www.example.com/lifecycle/mount-mods",
          "redirect" => nil,
          "params" => %{"_mounts" => 0}
        }
      }

      # ChannelTest.join/4 can't be used for successful LiveView joins, as it
      # asks the channel for its socket afterwards, so we join the server directly
      starter = fn _, _, spec -> Supervisor.start_child(sup, %{spec | id: make_ref()}) end

      assert {:ok, %{rendered: _}, _pid} =
               Phoenix.Channel.Server.join(socket, Channel, message, starter: starter)
    end

    test "a routed LiveView rejects a join with a nil URL", %{conn: conn} do
      html = conn |> get("/lifecycle/mount-mods") |> html_response(200)
      {_document, tree} = DOM.parse_document(html)
      [{id, session_token, static_token}] = TreeDOM.find_live_views(tree)

      assert {:ok, socket} = ChannelTest.connect(Socket, %{}, connect_info: %{session: %{}})

      assert {:error, %{reason: "unauthorized"}} =
               ChannelTest.join(socket, Channel, "lv:#{id}", %{
                 "session" => session_token,
                 "static" => static_token,
                 "url" => nil,
                 "params" => %{}
               })
    end

    test "a routed LiveView rejects a join with swapped session and static tokens", %{
      conn: conn
    } do
      path = "/lifecycle/mount-mods"
      html = conn |> get(path) |> html_response(200)
      {_document, tree} = DOM.parse_document(html)
      [{id, session_token, static_token}] = TreeDOM.find_live_views(tree)

      assert {:ok, socket} = ChannelTest.connect(Socket, %{}, connect_info: %{session: %{}})

      assert {:error, %{reason: "stale"}} =
               ChannelTest.join(socket, Channel, "lv:#{id}", %{
                 "session" => static_token,
                 "static" => session_token,
                 "url" => "http://www.example.com#{path}",
                 "params" => %{}
               })

      assert {:error, :invalid} =
               Session.verify_session(@endpoint, "lv:#{id}", session_token, session_token)

      assert {:error, :invalid} =
               Session.verify_session(@endpoint, "lv:#{id}", static_token, static_token)
    end

    test "with defaults", %{conn: conn} do
      path = "/thermo-live-session"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.name == :test

      assert conn |> get(path) |> html_response(200) |> verified_session() == %{}
    end

    test "with extra session metadata", %{conn: conn} do
      path = "/thermo-live-session-admin"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.name == :admin

      assert conn |> get(path) |> html_response(200) |> verified_session() ==
               %{"admin" => true}
    end

    test "with session MFA metadata", %{conn: conn} do
      path = "/thermo-live-session-mfa"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.name == :mfa

      assert conn |> get(path) |> html_response(200) |> verified_session() ==
               %{"inlined" => true, "called" => true}
    end

    test "with on_mount hook", %{conn: conn} do
      path = "/lifecycle/halt-connected-mount"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.extra == %{
               on_mount: [
                 %{
                   id: {Phoenix.LiveViewTest.Support.HaltConnectedMount, :default},
                   stage: :mount,
                   function:
                     Function.capture(
                       Phoenix.LiveViewTest.Support.HaltConnectedMount,
                       :on_mount,
                       4
                     )
                 }
               ]
             }

      assert conn |> get(path) |> html_response(200) =~
               "last_on_mount:Phoenix.LiveViewTest.Support.HaltConnectedMount"

      assert {:error, {:live_redirect, %{to: "/lifecycle"}}} = live(conn, path)
    end

    test "with on_mount {Module, arg}", %{conn: conn} do
      path = "/lifecycle/mount-mod-arg"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.extra == %{
               on_mount: [
                 %{
                   id: {Phoenix.LiveViewTest.Support.MountArgs, :inlined},
                   stage: :mount,
                   function:
                     Function.capture(Phoenix.LiveViewTest.Support.MountArgs, :on_mount, 4)
                 }
               ]
             }

      assert {:error, {:live_redirect, %{to: "/lifecycle?called=true&inlined=true"}}} =
               live(conn, path)
    end

    test "with on_mount [Module, ...]", %{conn: conn} do
      path = "/lifecycle/mount-mods"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.extra == %{
               on_mount: [
                 %{
                   id: {Phoenix.LiveViewTest.Support.OnMount, :default},
                   stage: :mount,
                   function: Function.capture(Phoenix.LiveViewTest.Support.OnMount, :on_mount, 4)
                 },
                 %{
                   id: {Phoenix.LiveViewTest.Support.OtherOnMount, :default},
                   stage: :mount,
                   function:
                     Function.capture(Phoenix.LiveViewTest.Support.OtherOnMount, :on_mount, 4)
                 }
               ]
             }

      assert {:ok, _, _} = live(conn, path)
    end

    test "with on_mount [{Module, arg}, ...]", %{conn: conn} do
      path = "/lifecycle/mount-mods-args"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.extra == %{
               on_mount: [
                 %{
                   id: {Phoenix.LiveViewTest.Support.OnMount, :other},
                   stage: :mount,
                   function: Function.capture(Phoenix.LiveViewTest.Support.OnMount, :on_mount, 4)
                 },
                 %{
                   id: {Phoenix.LiveViewTest.Support.OtherOnMount, :other},
                   stage: :mount,
                   function:
                     Function.capture(Phoenix.LiveViewTest.Support.OtherOnMount, :on_mount, 4)
                 }
               ]
             }

      assert {:ok, _, _} = live(conn, path)
    end

    test "raises when nesting" do
      assert_raise(RuntimeError, ~r"attempting to define live_session :invalid inside :ok", fn ->
        Code.eval_quoted(
          quote do
            defmodule NestedRouter do
              import Phoenix.LiveView.Router

              live_session :ok do
                live_session :invalid do
                end
              end
            end
          end
        )
      end)
    end

    test "raises when redefining" do
      assert_raise(RuntimeError, ~r"attempting to redefine live_session :one", fn ->
        Code.eval_quoted(
          quote do
            defmodule DupRouter do
              import Phoenix.LiveView.Router

              live_session :one do
              end

              live_session :two do
              end

              live_session :one do
              end
            end
          end
        )
      end)
    end

    test "with layout override", %{conn: conn} do
      path = "/dashboard-live-session-layout"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.extra == %{
               layout: {Phoenix.LiveViewTest.Support.LayoutView, :live_override}
             }

      {:ok, view, html} = live(conn, path)

      assert html =~
               ~r|<div[^>]+>LIVEOVERRIDESTART\-123\-The value is: 123\-LIVEOVERRIDEEND|

      assert render(view) =~
               ~r|<div[^>]+>LIVEOVERRIDESTART\-123\-The value is: 123\-LIVEOVERRIDEEND|
    end

    test "with layout override on disconnected render", %{conn: conn} do
      path = "/dashboard-live-session-layout"

      assert {:internal, route} =
               Route.live_link_info_without_checks(
                 @endpoint,
                 Phoenix.LiveViewTest.Support.Router,
                 path
               )

      assert route.live_session.extra == %{
               layout: {Phoenix.LiveViewTest.Support.LayoutView, :live_override}
             }

      conn = get(conn, path)

      assert html_response(conn, 200) =~
               ~r|<div[^>]+>LIVEOVERRIDESTART\-123\-The value is: 123\-LIVEOVERRIDEEND|
    end

    test "classifies route as external when same view, but different session" do
      # previously, a patch to the same LV, but a different path in a different live_session
      # would succeed when it should not
      {_, %Route{live_session: %{name: :test}}} =
        Route.live_link_info_without_checks(
          @endpoint,
          Phoenix.LiveViewTest.Support.Router,
          "/clock-live-session"
        )

      socket = %Phoenix.LiveView.Socket{
        router: Phoenix.LiveViewTest.Support.Router,
        endpoint: @endpoint,
        private: %{live_session_name: :test}
      }

      assert {:external, _} =
               Route.live_link_info!(
                 socket,
                 Phoenix.LiveViewTest.Support.ClockLive,
                 "/clock-live-session-admin"
               )

      assert {:internal, _} =
               Route.live_link_info!(
                 socket,
                 Phoenix.LiveViewTest.Support.ClockLive,
                 "/clock-live-session"
               )
    end
  end

  describe "live option validation" do
    test "raises ArgumentError when metadata is not a map" do
      assert_raise ArgumentError, ~r/expected live :metadata to be a map, got: :invalid/, fn ->
        defmodule InvalidMetadataRouter do
          import Phoenix.LiveViewTest, only: []
          use Phoenix.Router
          import Phoenix.LiveView.Router
          live("/foo", FooLive, metadata: :invalid)
        end
      end
    end

    test "raises ArgumentError when private is not a map" do
      assert_raise ArgumentError, ~r/expected live :private to be a map, got: :invalid/, fn ->
        defmodule InvalidPrivateRouter do
          import Phoenix.LiveViewTest, only: []
          use Phoenix.Router
          import Phoenix.LiveView.Router
          live("/foo", FooLive, private: :invalid)
        end
      end
    end

    test "raises ArgumentError when warn_on_verify is not a boolean" do
      assert_raise ArgumentError,
                   ~r/expected live :warn_on_verify to be a boolean, got: :invalid/,
                   fn ->
                     defmodule InvalidWarnOnVerifyRouter do
                       import Phoenix.LiveViewTest, only: []
                       use Phoenix.Router
                       import Phoenix.LiveView.Router
                       live("/foo", FooLive, warn_on_verify: :invalid)
                     end
                   end
    end
  end
end
