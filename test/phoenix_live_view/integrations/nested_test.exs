defmodule Phoenix.LiveView.NestedTest do
  use ExUnit.Case, async: true

  import Plug.Conn
  import Phoenix.ConnTest
  import Phoenix.LiveViewTest

  alias Phoenix.ChannelTest
  alias Phoenix.LiveView
  alias Phoenix.LiveView.{Channel, Session, Socket, Static}
  alias Phoenix.LiveViewTest.{DOM, TreeDOM}
  alias Phoenix.LiveViewTest.Support.{Endpoint, ClockLive, ClockControlsLive, LiveInComponent}

  require ChannelTest

  @endpoint Endpoint

  setup config do
    {:ok, conn: Plug.Test.init_test_session(build_conn(), config[:session] || %{})}
  end

  test "nested child render on disconnected mount", %{conn: conn} do
    conn =
      conn
      |> Plug.Test.init_test_session(%{nest: []})
      |> get("/thermo")

    html = html_response(conn, 200)
    assert html =~ "The temp is: 0"
    assert html =~ "time: 12:00"
    assert html =~ "<button phx-click=\"snooze\">+</button>"
  end

  @tag session: %{nest: []}
  test "nested child render on connected mount", %{conn: conn} do
    {:ok, thermo_view, _} = live(conn, "/thermo")

    html = render(thermo_view)
    assert html =~ "The temp is: 1"
    assert html =~ "time: 12:00"
    assert html =~ "<button phx-click=\"snooze\">+</button>"

    GenServer.call(thermo_view.pid, {:set, :nest, false})
    html = render(thermo_view)
    assert html =~ "The temp is: 1"
    refute html =~ "time"
    refute html =~ "snooze"
  end

  test "dynamically added children", %{conn: conn} do
    {:ok, thermo_view, _html} = live(conn, "/thermo")

    assert render(thermo_view) =~ "The temp is: 1"
    refute render(thermo_view) =~ "time"
    refute render(thermo_view) =~ "snooze"
    GenServer.call(thermo_view.pid, {:set, :nest, []})
    assert render(thermo_view) =~ "The temp is: 1"
    assert render(thermo_view) =~ "time"
    assert render(thermo_view) =~ "snooze"

    assert clock_view = find_live_child(thermo_view, "clock")
    assert controls_view = find_live_child(clock_view, "NY-controls")
    assert clock_view.module == ClockLive
    assert controls_view.module == ClockControlsLive

    assert render_click(controls_view, :snooze) == "<button phx-click=\"snooze\">+</button>"
    assert render(clock_view) =~ "time: 12:05"
    assert render(clock_view) =~ "<button phx-click=\"snooze\">+</button>"
    assert render(controls_view) =~ "<button phx-click=\"snooze\">+</button>"

    :ok = GenServer.call(clock_view.pid, {:set, "12:01"})

    assert render(clock_view) =~ "time: 12:01"
    assert render(thermo_view) =~ "time: 12:01"

    assert render(thermo_view) =~ "<button phx-click=\"snooze\">+</button>"
  end

  @tag session: %{nest: []}
  test "nested children are removed and killed", %{conn: conn} do
    Process.flag(:trap_exit, true)

    html_without_nesting =
      TreeDOM.normalize_to_tree("""
      <p>Redirect: none</p>
      <p>The temp is: 1</p>
      <button phx-click="dec">-</button>
      <button phx-click="inc">+</button>
      """)

    {:ok, thermo_view, _} = live(conn, "/thermo")

    assert find_live_child(thermo_view, "clock")

    refute TreeDOM.child_nodes(hd(TreeDOM.normalize_to_tree(render(thermo_view)))) ==
             html_without_nesting

    GenServer.call(thermo_view.pid, {:set, :nest, false})

    assert TreeDOM.child_nodes(hd(TreeDOM.normalize_to_tree(render(thermo_view)))) ==
             html_without_nesting

    refute find_live_child(thermo_view, "clock")
  end

  @tag session: %{dup: false}
  test "multiple nested children of same module", %{conn: conn} do
    {:ok, parent, _} = live(conn, "/same-child")
    assert tokyo = find_live_child(parent, "Tokyo")
    assert madrid = find_live_child(parent, "Madrid")
    assert toronto = find_live_child(parent, "Toronto")
    child_ids = for view <- [tokyo, madrid, toronto], do: view.id

    assert Enum.uniq(child_ids) == child_ids
    assert render(parent) =~ "Tokyo"
    assert render(parent) =~ "Madrid"
    assert render(parent) =~ "Toronto"
  end

  @tag session: %{dup: false}
  test "multiple nested children of same module with new session", %{conn: conn} do
    {:ok, parent, _} = live(conn, "/same-child")
    assert render_click(parent, :inc) =~ "Toronto"
  end

  test "nested within comprehensions", %{conn: conn} do
    users = [
      %{name: "chris", email: "chris@test"},
      %{name: "josé", email: "jose@test"}
    ]

    expected_users =
      TreeDOM.normalize_to_tree("<i>chris chris@test</i><i>josé jose@test</i>")
      |> TreeDOM.to_html()

    {:ok, thermo_view, html} =
      conn
      |> put_session(:nest, [])
      |> put_session(:users, users)
      |> live("/thermo")

    assert TreeDOM.normalize_to_tree(html) |> TreeDOM.to_html() =~ expected_users
    assert render(thermo_view) =~ expected_users
  end

  test "nested within live component" do
    assert {:ok, _view, _html} = live_isolated(build_conn(), LiveInComponent.Root)
  end

  test "raises on duplicate child LiveView id", %{conn: conn} do
    Process.flag(:trap_exit, true)

    {:ok, view, _html} =
      conn
      |> Plug.Conn.put_session(:user_id, 13)
      |> live("/root")

    :ok = GenServer.call(view.pid, {:dynamic_child, :static})

    assert Exception.format(:exit, catch_exit(render(view))) =~
             "expected exactly one node with id static, but got 2"
  end

  describe "navigation helpers" do
    @tag session: %{nest: []}
    test "push_navigate", %{conn: conn} do
      {:ok, thermo_view, html} = live(conn, "/thermo")
      assert html =~ "Redirect: none"

      assert clock_view = find_live_child(thermo_view, "clock")

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_navigate(socket, to: "/thermo?redirect=push")}
         end}
      )

      assert_redirect(thermo_view, "/thermo?redirect=push")
    end

    @tag session: %{nest: []}
    test "refute_redirect", %{conn: conn} do
      {:ok, thermo_view, _html} = live(conn, "/thermo")
      assert refute_redirected(thermo_view) == :ok

      # The test proxy sends the redirect to the test process and then stops.
      {_ref, _topic, proxy_pid} = thermo_view.proxy
      proxy_ref = Process.monitor(proxy_pid)

      send(
        find_live_child(thermo_view, "clock").pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_navigate(socket, to: "/some_url")}
         end}
      )

      assert_receive {:DOWN, ^proxy_ref, :process, _, _}

      assert refute_redirected(thermo_view, "/not_going_here") == :ok

      assert_raise ArgumentError,
                   ~r/not to redirect to "\/some_url", but got a redirect to "\/some_url"/,
                   fn ->
                     refute_redirected(thermo_view, "/some_url")
                   end

      {:ok, thermo_view, _html} = live(conn, "/thermo")

      {_ref, _topic, proxy_pid} = thermo_view.proxy
      proxy_ref = Process.monitor(proxy_pid)

      send(
        find_live_child(thermo_view, "clock").pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_navigate(socket, to: "/any_url")}
         end}
      )

      assert_receive {:DOWN, ^proxy_ref, :process, _, _}

      assert_raise ArgumentError, ~r/not to redirect, but got a redirect to "\/any_url"/, fn ->
        refute_redirected(thermo_view)
      end
    end

    @tag session: %{nest: []}
    test "push_navigate with destination that can vary", %{conn: conn} do
      {:ok, thermo_view, html} = live(conn, "/thermo")
      assert html =~ "Redirect: none"

      assert clock_view = find_live_child(thermo_view, "clock")

      id = Enum.random(1000..9999)

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_navigate(socket, to: "/thermo?redirect=#{id}")}
         end}
      )

      {path, _flash} = assert_redirect(thermo_view)
      assert path =~ ~r/\/thermo\?redirect=[0-9]+/
    end

    @tag session: %{nest: []}
    test "push_patch", %{conn: conn} do
      {:ok, thermo_view, html} = live(conn, "/thermo")
      assert html =~ "Redirect: none"
      assert clock_view = find_live_child(thermo_view, "clock")

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_patch(socket, to: "/thermo?redirect=patch")}
         end}
      )

      assert_patch(thermo_view, "/thermo?redirect=patch")
      assert render(thermo_view) =~ "Redirect: patch"
    end

    @tag session: %{nest: []}
    test "push_patch to destination which can vary", %{conn: conn} do
      {:ok, thermo_view, html} = live(conn, "/thermo")
      assert html =~ "Redirect: none"
      assert clock_view = find_live_child(thermo_view, "clock")

      id = Enum.random(1000..9999)

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_patch(socket, to: "/thermo?redirect=#{id}")}
         end}
      )

      path = assert_patch(thermo_view)
      assert path =~ ~r/\/thermo\?redirect=[0-9]+/
      assert render(thermo_view) =~ "Redirect: #{id}"
    end

    @tag session: %{nest: []}
    test "redirect from child", %{conn: conn} do
      {:ok, thermo_view, html} = live(conn, "/thermo")
      assert html =~ "Redirect: none"

      assert clock_view = find_live_child(thermo_view, "clock")

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.redirect(socket, to: "/thermo?redirect=redirect")}
         end}
      )

      assert_redirect(thermo_view, "/thermo?redirect=redirect")
    end

    @tag session: %{nest: []}
    test "external redirect from child", %{conn: conn} do
      {:ok, thermo_view, html} = live(conn, "/thermo")
      assert html =~ "Redirect: none"

      assert clock_view = find_live_child(thermo_view, "clock")

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.redirect(socket, external: "https://phoenixframework.org")}
         end}
      )

      assert_redirect(thermo_view, "https://phoenixframework.org")
    end
  end

  describe "sticky" do
    @tag session: %{name: "ny"}
    test "process does not go down with parent", %{conn: conn} do
      {:ok, clock_view, _html} = live(conn, "/clock?sticky=true")
      %Phoenix.LiveViewTest.View{} = sticky_child = find_live_child(clock_view, "ny-controls")
      child_pid = sticky_child.pid
      assert Process.alive?(child_pid)
      Process.monitor(child_pid)

      send(
        clock_view.pid,
        {:run,
         fn socket ->
           {:noreply, LiveView.push_navigate(socket, to: "/clock?sticky=true&redirected=true")}
         end}
      )

      assert_redirect(clock_view, "/clock?sticky=true&redirected=true")
      refute_receive {:DOWN, _ref, :process, ^child_pid, {:shutdown, :parent_exited}}
      # client proxy transport
      assert_receive {:DOWN, _ref, :process, ^child_pid, {:shutdown, :closed}}
    end

    test "sticky is taken from the session token", %{conn: conn} do
      # the test client never sends the sticky join param
      for {path, child_sticky?} <- [{"/clock?sticky=true", true}, {"/clock", false}] do
        {:ok, clock_view, _html} = live(conn, path)
        child = find_live_child(clock_view, "NY-controls")
        test_pid = self()

        for pid <- [clock_view.pid, child.pid] do
          send(
            pid,
            {:run,
             fn socket ->
               send(test_pid, {:sticky?, pid, socket.sticky?})
               {:noreply, socket}
             end}
          )
        end

        root_pid = clock_view.pid
        child_pid = child.pid
        assert_receive {:sticky?, ^root_pid, false}
        assert_receive {:sticky?, ^child_pid, ^child_sticky?}
      end
    end

    test "a LiveView joined with the sticky param still shuts down on navigation", %{
      conn: conn
    } do
      html = conn |> get("/clock") |> html_response(200)
      {_document, tree} = DOM.parse_document(html)
      [{id, session_token, static_token}, _child] = TreeDOM.find_live_views(tree)

      {:ok, socket} = ChannelTest.connect(Socket, %{}, connect_info: %{session: %{}})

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
          "url" => "http://www.example.com/clock",
          "params" => %{"_mounts" => 0},
          "sticky" => true
        }
      }

      # ChannelTest.join/4 can't be used for successful LiveView joins, as it
      # asks the channel for its socket afterwards, so we join the server directly
      starter = fn _, _, spec -> Supervisor.start_child(sup, %{spec | id: make_ref()}) end
      {:ok, _reply, pid} = Phoenix.Channel.Server.join(socket, Channel, message, starter: starter)
      ref = Process.monitor(pid)

      send(pid, {:run, fn socket -> {:noreply, LiveView.push_navigate(socket, to: "/clock")} end})

      assert_receive {:DOWN, ^ref, :process, ^pid, {:shutdown, {:live_redirect, _}}}
    end

    # TODO: Remove in 1.3 together with the fallback in Session.
    test "tokens without the sticky flag fall back to the token shape" do
      root = %{live_session_name: nil, parent_pid: nil}
      sticky_child = %{parent_pid: nil}
      nested_child = %{parent_pid: self()}

      for {token_fields, sticky?} <- [{root, false}, {sticky_child, true}, {nested_child, false}] do
        token =
          Static.sign_token(
            @endpoint,
            Map.merge(
              %{
                id: "phx-legacy",
                view: ClockControlsLive,
                root_view: ClockControlsLive,
                router: nil,
                root_pid: nil,
                session: %{}
              },
              token_fields
            )
          )

        assert {:ok, %Session{sticky?: ^sticky?}} =
                 Session.verify_session(@endpoint, "lv:phx-legacy", token, nil)
      end
    end
  end
end
