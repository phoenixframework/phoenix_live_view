defmodule Phoenix.LiveView.LiveStreamTest do
  use ExUnit.Case, async: true

  alias Phoenix.LiveView.LiveStream

  test "new raises on invalid options" do
    msg = ~r/stream :dom_id must return a function which accepts each item, got: false/

    assert_raise ArgumentError, msg, fn ->
      LiveStream.new(:numbers, 0, [1, 2, 3], dom_id: false)
    end
  end

  test "default dom_id" do
    stream = LiveStream.new(:users, 0, [%{id: 1}, %{id: 2}], [])

    assert stream.inserts == [
             {"users-2", -1, %{id: 2}, nil, nil},
             {"users-1", -1, %{id: 1}, nil, nil}
           ]
  end

  test "custom dom_id" do
    stream = LiveStream.new(:users, 0, [%{name: "u1"}, %{name: "u2"}], dom_id: &"u-#{&1.name}")

    assert stream.inserts == [
             {"u-u2", -1, %{name: "u2"}, nil, nil},
             {"u-u1", -1, %{name: "u1"}, nil, nil}
           ]
  end

  test "default dom_id without struct or map with :id" do
    msg = ~r/expected stream :users to be a struct or map with :id key/

    assert_raise ArgumentError, msg, fn ->
      LiveStream.new(:users, 0, [%{user_id: 1}, %{user_id: 2}], [])
    end
  end

  test "inserts are deduplicated (last insert wins)" do
    assert stream = LiveStream.new(:users, 0, [%{id: 1}, %{id: 2}], [])
    stream = LiveStream.insert_item(stream, %{id: 2, updated: true}, -1, nil, nil)
    stream = %{stream | consumable?: true}
    assert Enum.to_list(stream) == [{"users-1", %{id: 1}}, {"users-2", %{id: 2, updated: true}}]
  end

  describe "inserts match the entries of the comprehension" do
    import Phoenix.Component

    # Returns the ids and options of the inserts and the rendered names.
    defp render_stream(users, template) do
      stream =
        Enum.reduce(users, LiveStream.new(:users, "0", [], []), fn {user, at}, stream ->
          LiveStream.insert_item(stream, user, at, nil, false)
        end)

      %{dynamic: dynamic} = template.(%{users: stream, __changed__: nil})
      [%{entries: entries, stream: ["0", inserts, []]}] = dynamic.(false)
      names = for {_key, _vars, render} <- entries, do: List.last(render.(%{}, false))
      {for([id, at, nil, false] <- inserts, do: {id, at}), names}
    end

    defp users(assigns) do
      ~H"""
      <p :for={{id, user} <- @users} id={id}>{user.name}</p>
      """
    end

    defp visible_users(assigns) do
      ~H"""
      <p :for={{id, user} <- @users} :if={user.visible} id={id}>{user.name}</p>
      """
    end

    defp guarded_users(assigns) do
      ~H"""
      <%= for {id, user} when user.visible <- @users do %>
        <p id={id}>{user.name}</p>
      <% end %>
      """
    end

    defp user(id, name, visible \\ true), do: %{id: id, name: name, visible: visible}

    test "lists the newest insert first" do
      assert render_stream([{user(1, "a"), -1}, {user(2, "b"), 0}], &users/1) ==
               {[{"users-2", 0}, {"users-1", -1}], ["a", "b"]}
    end

    test "keeps the options of the first insert of an item" do
      users = [{user(1, "a"), 0}, {user(2, "b"), -1}, {user(1, "c"), -1}]

      assert render_stream(users, &users/1) ==
               {[{"users-1", 0}, {"users-2", -1}], ["b", "c"]}
    end

    test "omits items that the template filters" do
      users = [{user(1, "a"), -1}, {user(2, "b", false), -1}, {user(3, "c"), -1}]
      expected = {[{"users-3", -1}, {"users-1", -1}], ["a", "c"]}
      assert render_stream(users, &visible_users/1) == expected
      assert render_stream(users, &guarded_users/1) == expected
    end
  end
end
