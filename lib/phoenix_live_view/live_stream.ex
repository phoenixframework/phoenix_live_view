defmodule Phoenix.LiveView.LiveStream do
  @moduledoc false

  defstruct name: nil,
            dom_id: nil,
            ref: nil,
            inserts: [],
            deletes: [],
            reset?: false,
            consumable?: false

  alias Phoenix.LiveView.LiveStream

  def new(name, ref, items, opts) when is_list(opts) do
    dom_prefix = to_string(name)
    dom_id = Keyword.get_lazy(opts, :dom_id, fn -> &default_id(dom_prefix, &1) end)
    limit = opts[:limit]
    update_only = opts[:update_only]

    if not is_function(dom_id, 1) do
      raise ArgumentError,
            "stream :dom_id must return a function which accepts each item, got: #{inspect(dom_id)}"
    end

    # We need to go through the items one time to map them into the proper insert tuple format.
    # Conveniently, we reverse the list in this pass, which we need to in order to be consistent
    # with manually calling stream_insert multiple times, as stream_insert prepends.
    items_list =
      for item <- items, reduce: [] do
        items -> [{dom_id.(item), -1, item, limit, update_only} | items]
      end

    %LiveStream{
      ref: ref,
      name: name,
      dom_id: dom_id,
      inserts: items_list,
      deletes: [],
      reset?: false
    }
  end

  defp default_id(dom_prefix, %{id: id} = _struct_or_map), do: dom_prefix <> "-#{to_string(id)}"

  defp default_id(dom_prefix, other) do
    raise ArgumentError, """
    expected stream :#{dom_prefix} to be a struct or map with :id key, got: #{inspect(other)}

    If you would like to generate custom DOM IDs based on other keys, use `Phoenix.LiveView.stream_configure/3` with the :dom_id option beforehand.
    """
  end

  def reset(%LiveStream{} = stream) do
    %{stream | reset?: true}
  end

  def prune(%LiveStream{} = stream) do
    %{stream | inserts: [], deletes: [], reset?: false}
  end

  def delete_item(%LiveStream{} = stream, item) do
    delete_item_by_dom_id(stream, stream.dom_id.(item))
  end

  def delete_item_by_dom_id(%LiveStream{} = stream, dom_id) do
    %{stream | deletes: [dom_id | stream.deletes]}
  end

  def insert_item(%LiveStream{} = stream, item, at, limit, update_only) do
    item_id = stream.dom_id.(item)

    %{stream | inserts: [{item_id, at, item, limit, update_only} | stream.inserts]}
  end

  def mark_consumable(%Phoenix.LiveView.LiveStream{} = stream) do
    %{stream | consumable?: true}
  end

  def mark_consumable(collection), do: collection

  def entry_key(%LiveStream{}, {dom_id, _item}, _key), do: dom_id
  def entry_key(_collection, _entry, key), do: key

  # The client matches inserts to entries by position, so we only send inserts that
  # have an entry. An insert has no entry if the comprehension filters the item, or
  # if a later insert of the same item replaces it. In the latter case, we keep the
  # options of the first insert, because later ones update the item in place.
  #
  # Entries follow insertion order, while inserts list the newest item first.
  def annotate_comprehension(comprehension, %Phoenix.LiveView.LiveStream{} = stream) do
    options =
      for {id, at, _item, limit, update_only} <- stream.inserts,
          into: %{},
          do: {id, [id, at, limit, update_only]}

    inserts =
      Enum.reduce(comprehension.entries, [], fn {id, _vars, _render}, acc ->
        [Map.fetch!(options, id) | acc]
      end)

    data = [stream.ref, inserts, stream.deletes]

    if stream.reset? do
      Map.put(comprehension, :stream, data ++ [true])
    else
      Map.put(comprehension, :stream, data)
    end
  end

  def annotate_comprehension(comprehension, _collection), do: comprehension

  defimpl Enumerable, for: LiveStream do
    def count(%LiveStream{inserts: inserts}), do: {:ok, length(inserts)}

    def member?(%LiveStream{}, _item), do: raise(RuntimeError, "not implemented")

    def reduce(%LiveStream{} = stream, acc, fun) do
      if stream.consumable? do
        # the inserts are stored in reverse insert order, so we need to reverse them
        # before rendering; we also remove duplicates to only use the most recent
        # inserts, which, as the items are reversed, are first
        inserts = uniq_inserts(stream.inserts, [], %{})
        do_reduce(inserts, acc, fun)
      else
        raise ArgumentError, """
        streams can only be consumed directly by a for comprehension.
        If you are attempting to consume the stream ahead of time, such as with
        `Enum.with_index(@streams.#{stream.name})`, you need to place the relevant information
        within the stream items instead.
        """
      end
    end

    defp do_reduce(_list, {:halt, acc}, _fun), do: {:halted, acc}
    defp do_reduce(list, {:suspend, acc}, fun), do: {:suspended, acc, &do_reduce(list, &1, fun)}
    defp do_reduce([], {:cont, acc}, _fun), do: {:done, acc}

    defp do_reduce([{dom_id, _at, item, _limit, _update_only} | tail], {:cont, acc}, fun) do
      do_reduce(tail, fun.({dom_id, item}, acc), fun)
    end

    defp uniq_inserts([{id, _, _, _, _} | rest], inserts, ids) when is_map_key(ids, id),
      do: uniq_inserts(rest, inserts, ids)

    defp uniq_inserts([{id, _, _, _, _} = insert | rest], inserts, ids),
      do: uniq_inserts(rest, [insert | inserts], Map.put(ids, id, true))

    defp uniq_inserts([], inserts, _ids), do: inserts

    # Returns a function that slices the data structure contiguously.
    def slice(%LiveStream{}), do: raise(RuntimeError, "not implemented")
  end
end
