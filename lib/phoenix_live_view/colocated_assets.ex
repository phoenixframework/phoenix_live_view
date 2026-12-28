defmodule Phoenix.LiveView.ColocatedAssets do
  @moduledoc false

  defstruct [:relative_path, :data]

  @type t() :: %__MODULE__{
          relative_path: String.t(),
          data: term()
        }

  defmodule Entry do
    @moduledoc false
    defstruct [:filename, :data, :callback, :component]
  end

  @callback build_manifests(colocated :: list(t())) :: list({binary(), iodata()})

  @doc """
  Extracts content into the colocated directory.

  Returns an opaque struct that is stored as macro component data
  for manifest generation.

  The flow is:

    1. MacroComponent transform callback is called.
    2. The transform callback invokes ColocatedAssets.extract/5,
       which writes the content to the target directory.
    3. LiveView compiler invokes ColocatedAssets.compile/0.
    4. ColocatedAssets builds a list of `%ColocatedAssets{}` structs
       grouped by callback module and invokes the callback's
       `build_manifests/1` function.

  """
  def extract(callback_module, module, filename, text, data) do
    # _build/dev/phoenix-colocated/otp_app/MyApp.MyComponent/filename
    target_path =
      target_dir()
      |> Path.join(inspect(module))

    File.mkdir_p!(target_path)
    File.write!(Path.join(target_path, filename), text)

    %Entry{filename: filename, data: data, callback: callback_module}
  end

  @doc false
  def compile do
    # this step runs after all modules have been compiled
    # so we can write the final manifests and remove outdated files
    target_dir = target_dir()
    {callback_colocated_map, outdated_assets} = collect_files_and_outdated(target_dir)
    File.mkdir_p!(target_dir)

    warn_for_outdated_config!()

    manifests =
      Enum.flat_map(configured_callbacks(), fn callback_module ->
        true = Code.ensure_loaded?(callback_module)

        files =
          case callback_colocated_map do
            %{^callback_module => files} ->
              files

            _ ->
              []
          end

        callback_module.build_manifests(files)
      end)

    # A bundler watching the manifests (esbuild --watch, for example) may read
    # them at any moment, so a manifest is never removed before it is written:
    # it is only written when its content changed, and then replaced in one
    # step. Outdated manifests and component files are removed afterwards so
    # an active manifest never references a deleted file.
    written_manifests =
      for {name, content} <- manifests do
        path = Path.expand(name, target_dir)
        write_manifest!(path, content)
        path
      end

    clear_manifests!(target_dir, written_manifests)
    clear_outdated_assets!(outdated_assets)

    maybe_link_node_modules!()
  end

  defp write_manifest!(path, content) do
    # build_manifests/1 may return iodata
    content = IO.iodata_to_binary(content)

    case File.read(path) do
      {:ok, ^content} ->
        :ok

      _ ->
        dir = Path.dirname(path)
        name = Path.basename(path)
        unique = System.unique_integer([:positive])
        tmp_path = Path.join(dir, ".#{name}.#{System.pid()}.#{unique}.tmp")

        try do
          File.write!(tmp_path, content)
          File.rename!(tmp_path, path)
        rescue
          exception ->
            File.rm(tmp_path)
            reraise exception, __STACKTRACE__
        end
    end
  end

  defp clear_manifests!(target_dir, keep) do
    manifests =
      Path.wildcard(Path.join(target_dir, "*"))
      |> Enum.filter(&File.regular?(&1))
      |> Enum.reject(&(Path.expand(&1) in keep))

    for manifest <- manifests, do: File.rm!(manifest)
  end

  defp clear_outdated_assets!(outdated_assets) do
    for outdated <- outdated_assets do
      case outdated do
        {:file, path} -> File.rm!(path)
        {:dir, path} -> File.rm_rf!(path)
      end
    end
  end

  defp collect_files_and_outdated(target_dir) do
    {entries, outdated} =
      target_dir
      |> subdirectories()
      |> Enum.map(fn module_folder ->
        module = Module.concat([Path.basename(module_folder)])
        process_module(target_dir, module_folder, module)
      end)
      |> Enum.unzip()

    callback_colocated_map =
      entries
      |> List.flatten()
      |> Enum.group_by(fn {callback, _file} -> callback end, fn {_callback, file} -> file end)

    {callback_colocated_map, List.flatten(outdated)}
  end

  defp process_module(target_dir, module_folder, module) do
    with true <- Code.ensure_loaded?(module),
         data when data != %{} <- Phoenix.Component.MacroComponent.get_data(module),
         colocated when colocated != [] <- filter_colocated(data) do
      expected_files = Enum.map(colocated, fn %{filename: filename} -> filename end)
      files = File.ls!(module_folder)

      outdated_files =
        for file <- files -- expected_files do
          {:file, Path.join(module_folder, file)}
        end

      entries =
        Enum.map(colocated, fn %Entry{} = e ->
          absolute_path = Path.join(module_folder, e.filename)

          {e.callback,
           %__MODULE__{relative_path: Path.relative_to(absolute_path, target_dir), data: e.data}}
        end)

      {entries, outdated_files}
    else
      _ ->
        # either the module does not exist any more or
        # does not have any colocated assets
        {[], [{:dir, module_folder}]}
    end
  end

  defp filter_colocated(data) do
    for {macro_component, entries} <- data,
        %Entry{} = d <- entries do
      %{d | component: macro_component}
    end
  end

  defp maybe_link_node_modules! do
    settings = project_settings()

    {location, is_fallback} =
      case Keyword.get(settings, :node_modules_path, {:fallback, "assets/node_modules"}) do
        {:fallback, rel_path} -> {Path.absname(rel_path), true}
        path when is_binary(path) -> {Path.absname(path), false}
      end

    # a symlink pointing to a non-existing folder makes file watchers
    # (for example the one used by tailwind) fail on some operating systems,
    # so we only link the folder if it actually exists and otherwise remove
    # a previously created symlink; see https://github.com/phoenixframework/phoenix_live_view/issues/4447
    if File.dir?(location) do
      do_symlink(location, is_fallback)
    else
      remove_symlink!(node_modules_link(), nil)
    end
  end

  defp relative_to_target(location) do
    if function_exported?(Path, :relative_to, 3) do
      apply(Path, :relative_to, [location, target_dir(), [force: true]])
    else
      Path.relative_to(location, target_dir())
    end
  end

  defp do_symlink(node_modules_path, is_fallback) do
    relative_node_modules_path = relative_to_target(node_modules_path)
    target = node_modules_link()

    # the existing symlink can point to an outdated location, for example
    # when the :node_modules_path setting changed
    remove_symlink!(target, relative_node_modules_path)

    with {:error, reason} when reason != :eexist <-
           File.ln_s(relative_node_modules_path, target),
         false <- Keyword.get(global_settings(), :disable_symlink_warning, false) do
      disable_hint = """
      If you don't use colocated hooks / js / css or you don't need to import files from "assets/node_modules"
      in your colocated assets, you can simply disable this warning by setting

          config :phoenix_live_view, :colocated_assets,
            disable_symlink_warning: true
      """

      IO.warn("""
      Failed to symlink node_modules folder for colocated assets: #{inspect(reason)}

      See the documentation for Phoenix.LiveView.ColocatedJS for details.

      On Windows, you can address this issue by starting your Windows terminal at least once
      with "Run as Administrator" and then running your Phoenix application.#{is_fallback && "\n\n" <> disable_hint}
      """)
    end
  end

  defp node_modules_link do
    Path.join(target_dir(), "node_modules")
  end

  # removes the symlink at target, unless it already points to keep.
  # We use File.rm_rf!/1 instead of File.rm!/1, because on Windows a symlink
  # to a directory has to be removed with rmdir; it does not follow the symlink
  defp remove_symlink!(target, keep) do
    case File.read_link(target) do
      {:ok, ^keep} -> :ok
      {:ok, _outdated} -> File.rm_rf!(target)
      # it does not exist or it is not a symlink, so we leave it alone
      {:error, _reason} -> :ok
    end
  end

  defp configured_callbacks do
    [
      # Hardcoded for now
      Phoenix.LiveView.ColocatedJS,
      Phoenix.LiveView.ColocatedCSS
    ]
  end

  defp global_settings do
    Application.get_env(
      :phoenix_live_view,
      :colocated_assets,
      Application.get_env(:phoenix_live_view, :colocated_js, [])
    )
  end

  defp project_settings do
    lv_config =
      Mix.Project.config()
      |> Keyword.get(:phoenix_live_view, [])

    Keyword.get_lazy(lv_config, :colocated_assets, fn ->
      Keyword.get(lv_config, :colocated_js, [])
    end)
  end

  defp target_dir do
    app = to_string(Mix.Project.config()[:app])
    default = Path.join(Mix.Project.build_path(), "phoenix-colocated")

    global_settings()
    |> Keyword.get(:target_directory, default)
    |> Path.join(app)
  end

  defp subdirectories(path) do
    Path.wildcard(Path.join(path, "*")) |> Enum.filter(&File.dir?(&1))
  end

  defp warn_for_outdated_config! do
    case Application.get_env(:phoenix_live_view, :colocated_js) do
      nil ->
        :ok

      _ ->
        IO.warn("""
        The :colocated_js configuration option is deprecated!

        Instead of

            config :phoenix_live_view, :colocated_js, ...

        use

            config :phoenix_live_view, :colocated_assets, ...

        """)
    end

    lv_config =
      Mix.Project.config()
      |> Keyword.get(:phoenix_live_view, [])

    case Keyword.get(lv_config, :colocated_js) do
      nil ->
        :ok

      _ ->
        IO.warn("""
        The :colocated_js configuration option is deprecated!

        Instead of

            [
              ...,
              phoenix_live_view: [colocated_js: ...]
            ]

        use

            [
              ...,
              phoenix_live_view: [colocated_assets: ...]
            ]

        in your mix.exs project configuration.
        """)
    end
  end
end
