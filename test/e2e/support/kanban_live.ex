defmodule Phoenix.LiveViewTest.E2E.KanbanLive do
  use Phoenix.LiveView

  alias Phoenix.LiveView.JS

  # Cards move between columns. Each column is a component that updates on its own,
  # so a card can be in both columns for a moment, or in none.

  defmodule Card do
    use Phoenix.LiveComponent

    def render(assigns) do
      ~H"""
      <article id={@id}>{@title} <.badge /></article>
      """
    end

    defp badge(assigns), do: ~H"<b>badge</b>"
  end

  defmodule Column do
    use Phoenix.LiveComponent

    def update(%{move: {:insert, card}}, socket) do
      {:ok,
       socket
       |> update(:cards, &(&1 ++ [card]))
       |> stream_insert(:items, card)}
    end

    def update(%{move: {:delete, card}}, socket) do
      {:ok,
       socket
       |> update(:cards, &(&1 -- [card]))
       |> stream_delete(:items, card)}
    end

    def update(assigns, socket) do
      {:ok,
       socket
       |> assign(assigns)
       |> stream_configure(:items, dom_id: &"item-#{&1.id}")
       |> stream(:items, assigns.cards)}
    end

    def render(assigns) do
      ~H"""
      <section id={@id}>
        <div id={"#{@id}-cards"}>
          <.live_component
            :for={card <- @cards}
            module={Card}
            id={"card-#{card.id}"}
            title={card.title}
          />
        </div>
        <ul id={"#{@id}-items"} phx-update="stream">
          <li :for={{id, card} <- @streams.items} id={id}>{card.title}</li>
        </ul>
      </section>
      """
    end
  end

  @card %{id: 1, title: "Card"}

  def mount(_params, _session, socket) do
    {:ok, assign(socket, card: @card)}
  end

  def render(assigns) do
    ~H"""
    <%= for {from, to} <- [{"left", "right"}, {"right", "left"}], first <- ["new", "old"] do %>
      <button phx-click={JS.push("move", value: %{from: from, to: to, first: first})}>
        {from} to {to}, {first} column first
      </button>
    <% end %>
    <.live_component module={Column} id="left" cards={[@card]} />
    <.live_component module={Column} id="right" cards={[]} />
    """
  end

  def handle_event("move", %{"from" => from, "to" => to, "first" => first}, socket) do
    updates = [{to, {:insert, @card}}, {from, {:delete, @card}}]
    updates = if first == "new", do: updates, else: Enum.reverse(updates)
    for {id, move} <- updates, do: send_update(Column, id: id, move: move)
    {:noreply, socket}
  end
end
