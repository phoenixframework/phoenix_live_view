defmodule Phoenix.LiveView.Session do
  @moduledoc false
  alias Phoenix.LiveView.{Session, Route, Static}

  defstruct id: nil,
            view: nil,
            root_view: nil,
            parent_pid: nil,
            root_pid: nil,
            session: %{},
            redirected?: false,
            router: nil,
            route_required?: false,
            sticky?: false,
            flash: nil,
            live_session_name: nil,
            assign_new: []

  def authorize_root_redirect(%Session{} = session, %Route{} = route) do
    %Session{live_session_name: session_name} = session

    case route.live_session do
      %{name: ^session_name} ->
        {:ok, replace_root(session, route.view, self())}

      %{} ->
        :error
    end
  end

  defp replace_root(%Session{} = session, new_root_view, root_pid) when is_pid(root_pid) do
    %{
      session
      | view: new_root_view,
        root_view: new_root_view,
        root_pid: root_pid,
        assign_new: [],
        redirected?: true,
        sticky?: false
    }
  end

  @doc """
  Verifies the session token.

  Returns the decoded map of session data or an error.

  ## Examples

      iex> verify_session(AppWeb.Endpoint, "topic", encoded_token, static_token)
      {:ok, %Session{} = decoded_session}

      iex> verify_session(AppWeb.Endpoint, "topic", "bad token", "bac static")
      {:error, :invalid}

      iex> verify_session(AppWeb.Endpoint, "topic", "expired", "expired static")
      {:error, :expired}
  """
  def verify_session(endpoint, topic, session_token, static_token) do
    with {:ok, %{id: id} = session} <- verify_session_token(endpoint, session_token),
         :ok <- verify_topic(topic, id),
         {:ok, static} <- verify_static_token(endpoint, id, static_token) do
      merged_session = Map.merge(session, static)
      live_session_name = merged_session[:live_session_name]

      session = %Session{
        id: id,
        view: merged_session.view,
        root_view: merged_session.root_view,
        parent_pid: merged_session.parent_pid,
        root_pid: merged_session.root_pid,
        session: merged_session.session,
        assign_new: merged_session.assign_new,
        live_session_name: live_session_name,
        route_required?: route_required?(session),
        sticky?: sticky?(session),
        # optional keys
        router: merged_session[:router],
        flash: merged_session[:flash]
      }

      {:ok, session}
    end
  end

  defp route_required?(%{route_required?: required?}), do: required?

  # TODO: Remove this fallback in 1.3. Older routed root tokens always include
  # live_session_name, even for a session named nil. Nested tokens omit the key,
  # including those for sticky LiveViews.
  defp route_required?(session) do
    not is_nil(session[:router]) and Map.has_key?(session, :live_session_name)
  end

  defp sticky?(%{sticky?: sticky?}), do: sticky? == true

  # TODO: Remove this fallback in 1.3. Older root tokens always include
  # live_session_name, even for a session named nil. Nested tokens omit the key,
  # and only sticky nested tokens set parent_pid to nil.
  defp sticky?(session) do
    is_nil(session[:parent_pid]) and not Map.has_key?(session, :live_session_name)
  end

  defp verify_topic("lv:" <> session_id, session_id), do: :ok
  defp verify_topic(_topic, _session_id), do: {:error, :invalid}

  # Session and static tokens share the same salt. Changing the salt would
  # invalidate tokens of pages rendered before an upgrade, so we tell them
  # apart by their keys: only session tokens have :view and only static
  # tokens have :assign_new. We also only take the static fields, so a
  # static token can never override the view, router, or live session.
  defp verify_session_token(endpoint, token) do
    case Static.verify_token(endpoint, token) do
      {:ok, %{id: _, view: _} = session} when not is_map_key(session, :assign_new) ->
        {:ok, session}

      {:ok, _} ->
        {:error, :invalid}

      {:error, _} = error ->
        error
    end
  end

  defp verify_static_token(_endpoint, _id, nil), do: {:ok, %{assign_new: []}}

  defp verify_static_token(endpoint, id, token) do
    case Static.verify_token(endpoint, token) do
      {:ok, %{id: ^id, assign_new: _} = static} when not is_map_key(static, :view) ->
        {:ok, Map.take(static, [:flash, :assign_new])}

      {:ok, _} ->
        {:error, :invalid}

      {:error, _} = error ->
        error
    end
  end
end
