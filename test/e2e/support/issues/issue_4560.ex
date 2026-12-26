defmodule Phoenix.LiveViewTest.E2E.Issue4560Live do
  use Phoenix.LiveView

  def mount(_params, _session, socket) do
    {:ok, assign(socket, text: "one")}
  end

  def handle_params(_params, _uri, socket) do
    {:noreply, socket}
  end

  def handle_info({:text, text}, socket) do
    {:noreply, assign(socket, text: text)}
  end

  def handle_info(:patch, socket) do
    {:noreply, push_patch(socket, to: "/issues/4560?from=server")}
  end

  def render(assigns) do
    ~H"""
    <.link id="link" patch="/issues/4560?from=link">Patch</.link>
    <p id="text">{@text}</p>
    """
  end
end
