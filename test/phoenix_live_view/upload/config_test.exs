defmodule Phoenix.LiveView.UploadConfigTest do
  use ExUnit.Case, async: true

  alias Phoenix.LiveView
  alias Phoenix.LiveView.{UploadConfig, UploadEntry}

  defp build_socket() do
    %LiveView.Socket{}
  end

  defp drop_entry(%UploadConfig{} = conf, ref) do
    entry = UploadConfig.get_entry_by_ref(conf, ref)
    UploadConfig.drop_entry(conf, entry)
  end

  describe "allow_upload/3" do
    test "raises when no or invalid :accept provided" do
      assert_raise ArgumentError, ~r/the :accept option is required/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, max_entries: 5)
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: [])
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :bad)
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: "bad")
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: ["bad"])
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: ~w(.foobarbaz))
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: ~w(.jpg image/jpeg bad))
      end

      assert_raise ArgumentError, ~r/invalid accept filter provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: ~w(foo/*))
      end
    end

    test ":accept supports list of extensions and mime types" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(.jpg .jpeg))
      assert %UploadConfig{name: :avatar} = conf = socket.assigns.uploads.avatar
      assert conf.accept == ".jpg,.jpeg"
      assert conf.acceptable_types == MapSet.new(["image/jpeg"])

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(image/png .jpeg))
      assert %UploadConfig{name: :avatar} = conf = socket.assigns.uploads.avatar
      assert conf.accept == "image/png,.jpeg"
      assert conf.acceptable_types == MapSet.new(["image/jpeg", "image/png"])
      assert conf.acceptable_exts == MapSet.new([".jpeg"])

      doc =
        ~w(.doc .docx .xml application/msword application/vnd.openxmlformats-officedocument.wordprocessingml.document)

      html_doc = Enum.join(doc, ",")

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: doc)

      assert %UploadConfig{
               name: :avatar,
               accept: ^html_doc
             } = conf = socket.assigns.uploads.avatar

      assert conf.acceptable_types ==
               MapSet.new([
                 "application/msword",
                 "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                 "text/xml"
               ])

      assert conf.acceptable_exts == MapSet.new(~w(.doc .docx .xml))
    end

    test ":accept supports :any file" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      assert %UploadConfig{name: :avatar, accept: :any} = socket.assigns.uploads.avatar
    end

    test ":accept supports wildcard types" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(image/*))
      assert %UploadConfig{name: :avatar} = conf = socket.assigns.uploads.avatar
      assert conf.accept == "image/*"
      assert conf.acceptable_types == MapSet.new(["image/*"])
      assert conf.acceptable_exts == MapSet.new([])

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(audio/*))
      assert %UploadConfig{name: :avatar} = conf = socket.assigns.uploads.avatar
      assert conf.accept == "audio/*"
      assert conf.acceptable_types == MapSet.new(["audio/*"])
      assert conf.acceptable_exts == MapSet.new([])

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(video/*))
      assert %UploadConfig{name: :avatar} = conf = socket.assigns.uploads.avatar
      assert conf.accept == "video/*"
      assert conf.acceptable_types == MapSet.new(["video/*"])
      assert conf.acceptable_exts == MapSet.new([])

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(video/* .gif))
      assert %UploadConfig{name: :avatar} = conf = socket.assigns.uploads.avatar
      assert conf.accept == "video/*,.gif"
      assert conf.acceptable_types == MapSet.new(["image/gif", "video/*"])
      assert conf.acceptable_exts == MapSet.new([".gif"])
    end

    test "raises when invalid :max_entries provided" do
      assert_raise ArgumentError, ~r/invalid :max_entries value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: -1)
      end

      assert_raise ArgumentError, ~r/invalid :max_entries value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 0)
      end

      assert_raise ArgumentError, ~r/invalid :max_entries value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: "bad")
      end
    end

    test "raises when invalid :max_file_size provided" do
      assert_raise ArgumentError, ~r/invalid :max_file_size value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_file_size: -1)
      end

      assert_raise ArgumentError, ~r/invalid :max_file_size value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_file_size: 0)
      end

      assert_raise ArgumentError, ~r/invalid :max_file_size value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_file_size: "bad")
      end
    end

    test "supports optional :max_file_size" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      assert %UploadConfig{max_file_size: 8_000_000} = socket.assigns.uploads.avatar

      socket =
        LiveView.allow_upload(build_socket(), :avatar,
          accept: :any,
          max_file_size: 10_000_000
        )

      assert %UploadConfig{max_file_size: 10_000_000} = socket.assigns.uploads.avatar
    end

    test "supports :max_entries_mode and defaults to :selected" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      assert socket.assigns.uploads.avatar.max_entries_mode == :selected

      socket =
        LiveView.allow_upload(build_socket(), :avatar,
          accept: :any,
          max_entries_mode: :total
        )

      assert socket.assigns.uploads.avatar.max_entries_mode == :total

      assert_raise ArgumentError, ~r/invalid :max_entries_mode value provided/, fn ->
        LiveView.allow_upload(build_socket(), :avatar,
          accept: :any,
          max_entries_mode: :invalid
        )
      end
    end

    test "raises when invalid :validator provided" do
      assert_raise ArgumentError, ~r/invalid :validator value provided to allow_upload/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, validator: 0)
      end

      assert_raise ArgumentError, ~r/invalid :validator value provided to allow_upload/, fn ->
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, validator: "bad")
      end

      assert_raise ArgumentError, ~r/invalid :validator value provided to allow_upload/, fn ->
        wrong_arity_fun = fn _, _ -> :ok end
        LiveView.allow_upload(build_socket(), :avatar, accept: :any, validator: wrong_arity_fun)
      end
    end

    test "supports optional :validator" do
      socket =
        LiveView.allow_upload(build_socket(), :avatar,
          accept: :any,
          validator: fn _ -> :ok end
        )

      %UploadConfig{validator: validator_fun} = socket.assigns.uploads.avatar
      assert is_function(validator_fun, 1)
    end
  end

  describe "disallow_upload/2" do
    test "disallows upload" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      assert socket.assigns.uploads.avatar.allowed?
      socket = LiveView.disallow_upload(socket, :avatar)
      refute socket.assigns.uploads.avatar.allowed?
    end

    test "raises when upload has active entries" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)

      {:ok, socket} =
        LiveView.Upload.put_entries(
          socket,
          socket.assigns.uploads.avatar,
          [
            build_client_entry(:avatar, %{"size" => 1024})
          ],
          nil
        )

      assert_raise RuntimeError, ~r/unable to disallow_upload/, fn ->
        LiveView.disallow_upload(socket, :avatar)
      end
    end
  end

  describe "fail_entry/3" do
    test "retains the entry with its error and rejects further registration" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      %{"ref" => ref} = entry = build_client_entry(:avatar)
      assert {:ok, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])

      avatar = UploadConfig.fail_entry(avatar, ref, {:writer_failure, :custom_error})

      assert [%UploadEntry{ref: ^ref}] = avatar.entries
      assert avatar.errors == [{ref, {:writer_failure, :custom_error}}]

      assert UploadConfig.entry_pid(avatar, UploadConfig.get_entry_by_ref(avatar, ref)) == nil

      assert UploadConfig.register_entry_upload(avatar, self(), ref) == {:error, :disallowed}

      # the failed entry is kept when its upload channel goes down
      assert UploadConfig.unregister_completed_entry(avatar, ref) == avatar
    end

    test "ignores a failure reported for an entry that is already gone" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      %{"ref" => ref} = entry = build_client_entry(:avatar)
      assert {:ok, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])

      avatar = drop_entry(avatar, ref)

      assert UploadConfig.fail_entry(avatar, ref, {:writer_failure, :custom_error}) == avatar
    end

    test "does not accumulate the same error for a retained entry" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      %{"ref" => ref} = entry = build_client_entry(:avatar)
      assert {:ok, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])

      avatar =
        avatar
        |> UploadConfig.fail_entry(ref, {:writer_failure, :custom_error})
        |> UploadConfig.fail_entry(ref, {:writer_failure, :custom_error})

      assert avatar.errors == [{ref, {:writer_failure, :custom_error}}]

      # distinct errors for the same entry are still kept
      avatar = UploadConfig.put_error(avatar, ref, :external_client_failure)

      assert avatar.errors == [
               {ref, {:writer_failure, :custom_error}},
               {ref, :external_client_failure}
             ]
    end
  end

  describe "put_entries/2" do
    test "does not overwrite existing refs" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 1)

      %{
        "name" => name,
        "relative_path" => relative_path,
        "size" => size,
        "ref" => ref,
        "type" => type
      } = entry = build_client_entry(:avatar)

      assert {:ok, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])
      entries_before = avatar.entries

      assert [
               %Phoenix.LiveView.UploadEntry{
                 client_name: ^name,
                 client_relative_path: ^relative_path,
                 client_size: ^size,
                 client_type: ^type,
                 ref: ^ref
               }
             ] = entries_before

      modified_entry = Map.update!(entry, "size", fn _ -> 5009 end)
      assert {:ok, avatar} = UploadConfig.put_entries(avatar, [modified_entry])
      assert entries_before == avatar.entries
    end

    test "replaces sole entry for max_entries of 1" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 1)

      %{
        "name" => name,
        "relative_path" => relative_path,
        "size" => size,
        "ref" => ref,
        "type" => type
      } = entry = build_client_entry(:avatar)

      assert {:ok, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])
      entries_before = avatar.entries

      assert [
               %Phoenix.LiveView.UploadEntry{
                 client_name: ^name,
                 client_relative_path: ^relative_path,
                 client_size: ^size,
                 client_type: ^type,
                 ref: ^ref
               }
             ] = entries_before

      modified_entry = Map.update!(entry, "ref", fn _ -> "1234" end)
      assert {:ok, avatar} = UploadConfig.put_entries(avatar, [modified_entry])
      assert entries_before != avatar.entries
      assert length(avatar.entries) == 1
    end

    test "replaces retained entries after too_many_files for max_entries of 1" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 1)
      config = socket.assigns.uploads.avatar

      assert {:error, config} =
               UploadConfig.put_entries(config, [
                 build_client_entry(:avatar, %{"name" => "first.jpg"}),
                 build_client_entry(:avatar, %{"name" => "second.jpg"})
               ])

      assert Enum.map(config.entries, & &1.client_name) == ["first.jpg", "second.jpg"]
      assert config.errors == [{config.ref, :too_many_files}]

      assert {:ok, config} =
               UploadConfig.put_entries(config, [
                 build_client_entry(:avatar, %{"name" => "replacement.jpg"})
               ])

      assert [%UploadEntry{client_name: "replacement.jpg"}] = config.entries
      assert config.errors == []
    end

    test "retains at most max(max_entries * 2, 100) entries" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 3)
      client_entries = for _ <- 1..150, do: build_client_entry(:avatar)

      assert {:error, avatar} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, client_entries)

      assert Enum.map(avatar.entries, & &1.ref) ==
               client_entries |> Enum.take(100) |> Enum.map(& &1["ref"])

      assert map_size(avatar.entry_refs_to_pids) == 100
      assert avatar.errors == [{avatar.ref, :too_many_files}]

      assert {:error, avatar} =
               UploadConfig.put_entries(avatar, [build_client_entry(:avatar)])

      assert length(avatar.entries) == 100

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: ~w(.jpg), max_entries: 60)

      invalid_entries =
        for _ <- 1..150,
            do: build_client_entry(:avatar, %{"name" => "foo.txt", "type" => "text/plain"})

      assert {:error, avatar} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, invalid_entries)

      assert length(avatar.entries) == 120
      assert length(avatar.errors) == 121
    end

    test "returns error when greater than max_entries are provided" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)

      entry = build_client_entry(:avatar)

      assert {:error, avatar} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar),
                 entry
               ])

      assert avatar.errors == [{avatar.ref, :too_many_files}]
    end

    test "counts consumed entries towards max_entries until the upload is allowed again" do
      socket =
        LiveView.allow_upload(build_socket(), :avatar,
          accept: :any,
          auto_upload: true,
          max_entries: 2,
          max_entries_mode: :total
        )

      assert {:ok, avatar} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar)
               ])

      [first_entry] = avatar.entries
      avatar = UploadConfig.consume_entry(avatar, first_entry)

      assert avatar.consumed_entries == 1
      assert avatar.entries == []

      assert {:ok, avatar} = UploadConfig.put_entries(avatar, [build_client_entry(:avatar)])
      [second_entry] = avatar.entries
      avatar = UploadConfig.consume_entry(avatar, second_entry)

      assert avatar.consumed_entries == 2
      assert avatar.entries == []

      assert {:ok, avatar} = UploadConfig.put_entries(avatar, [build_client_entry(:avatar)])
      assert avatar.errors == [{avatar.ref, :too_many_files}]

      socket =
        put_in(socket.assigns.uploads.avatar, UploadConfig.drop_entry(avatar, hd(avatar.entries)))

      socket =
        LiveView.allow_upload(socket, :avatar,
          accept: :any,
          max_entries: 2,
          max_entries_mode: :total
        )

      assert socket.assigns.uploads.avatar.consumed_entries == 0
    end

    test "consumed entries free capacity in the default max_entries mode" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 1)

      assert {:ok, avatar} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar)
               ])

      [entry] = avatar.entries
      avatar = UploadConfig.consume_entry(avatar, entry)

      assert avatar.consumed_entries == 0
      assert {:ok, avatar} = UploadConfig.put_entries(avatar, [build_client_entry(:avatar)])
      assert length(avatar.entries) == 1
      assert avatar.errors == []
    end

    test "cancelling an entry does not consume a max_entries slot" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_entries: 1)

      assert {:ok, avatar} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar)
               ])

      [entry] = avatar.entries
      avatar = UploadConfig.drop_entry(avatar, entry)

      assert avatar.consumed_entries == 0
      assert {:ok, avatar} = UploadConfig.put_entries(avatar, [build_client_entry(:avatar)])
      assert length(avatar.entries) == 1
      assert avatar.errors == []
    end

    test "returns error when entry with greater than max_file_size provided" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)
      entry = build_client_entry(:avatar, %{"size" => 8_000_001})
      assert {:error, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])
      assert avatar.errors == [{entry["ref"], :too_large}]

      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any, max_file_size: 1024)
      entry = build_client_entry(:avatar, %{"size" => 2048})
      assert {:error, avatar} = UploadConfig.put_entries(socket.assigns.uploads.avatar, [entry])
      assert avatar.errors == [{entry["ref"], :too_large}]
    end

    test "validates client size less than :max_file_size and generates uuid when valid" do
      socket = LiveView.allow_upload(build_socket(), :avatar, accept: :any)

      {:ok, config} =
        UploadConfig.put_entries(socket.assigns.uploads.avatar, [
          build_client_entry(:avatar, %{"size" => 1024})
        ])

      assert [%UploadEntry{client_size: 1024, uuid: uuid}] = config.entries
      assert uuid
    end

    test "validates entries accepted by extension" do
      socket =
        build_socket()
        |> LiveView.allow_upload(:avatar, accept: ~w(.jpg .jpeg), max_entries: 5)
        |> LiveView.allow_upload(:hero, accept: ~w(.jpg .jpeg), max_entries: 5)
        |> LiveView.allow_upload(:audio, accept: ~w(.wav), max_entries: 2)

      assert {:ok, config} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar, %{"name" => "photo.jpg", "type" => "image/jpeg"}),
                 build_client_entry(:avatar, %{"name" => "photo.JPG", "type" => "image/jpeg"}),
                 build_client_entry(:avatar, %{"name" => "photo.jpeg", "type" => "image/jpeg"}),
                 build_client_entry(:avatar, %{"name" => "photo.JPEG", "type" => "image/jpeg"})
               ])

      assert [
               %UploadEntry{client_name: "photo.jpg"},
               %UploadEntry{client_name: "photo.JPG"},
               %UploadEntry{client_name: "photo.jpeg"},
               %UploadEntry{client_name: "photo.JPEG"}
             ] = config.entries

      assert {:ok, config} =
               UploadConfig.put_entries(socket.assigns.uploads.audio, [
                 build_client_entry(:audio, %{"name" => "audio.wav", "type" => "audio/wav"}),
                 build_client_entry(:audio, %{"name" => "audio.WAV", "type" => "audio/wav"})
               ])

      assert [
               %UploadEntry{client_name: "audio.wav"},
               %UploadEntry{client_name: "audio.WAV"}
             ] = config.entries

      hero_config = socket.assigns.uploads.hero
      entry = build_client_entry(:avatar, %{"name" => "file.gif"})

      assert {:error, %UploadConfig{} = hero_config} =
               UploadConfig.put_entries(hero_config, [entry])

      assert hero_config.errors == [{entry["ref"], :not_accepted}]

      hero_config = drop_entry(hero_config, entry["ref"])
      entry = build_client_entry(:avatar, %{"name" => "file.gif", "type" => "image/png"})

      assert {:error, %UploadConfig{} = hero_config} =
               UploadConfig.put_entries(hero_config, [entry])

      assert hero_config.errors == [{entry["ref"], :not_accepted}]

      hero_config = drop_entry(hero_config, entry["ref"])
      entry = build_client_entry(:avatar, %{"name" => "file", "type" => "image/png"})

      assert {:error, %UploadConfig{} = hero_config} =
               UploadConfig.put_entries(hero_config, [entry])

      assert hero_config.errors == [{entry["ref"], :not_accepted}]
    end

    test "validates entries accepted by type" do
      socket =
        build_socket()
        |> LiveView.allow_upload(:avatar, accept: ~w(image/png image/jpeg), max_entries: 4)
        |> LiveView.allow_upload(:hero, accept: ~w(image/png image/jpeg), max_entries: 4)

      assert {:ok, config} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar, %{"name" => "photo", "type" => "image/png"}),
                 build_client_entry(:avatar, %{"name" => "photo", "type" => "image/jpeg"})
               ])

      assert [
               %UploadEntry{client_name: "photo", client_type: "image/png"},
               %UploadEntry{client_name: "photo", client_type: "image/jpeg"}
             ] = config.entries

      hero_config = socket.assigns.uploads.hero
      entry = build_client_entry(:avatar, %{"name" => "photo", "type" => "image/gif"})
      assert {:error, hero_config} = UploadConfig.put_entries(hero_config, [entry])
      assert hero_config.errors == [{entry["ref"], :not_accepted}]

      hero_config = drop_entry(hero_config, entry["ref"])

      entry =
        build_client_entry(:avatar, %{"name" => "photo.jpg", "type" => "application/x-httpd-php"})

      assert {:error, hero_config} = UploadConfig.put_entries(hero_config, [entry])
      assert hero_config.errors == [{entry["ref"], :not_accepted}]
    end

    test "puts list of entries accepted by extension OR type" do
      socket =
        LiveView.allow_upload(build_socket(), :avatar,
          accept: ~w(image/* .pdf audio/mpeg),
          max_entries: 8
        )

      assert {:ok, config} =
               UploadConfig.put_entries(socket.assigns.uploads.avatar, [
                 build_client_entry(:avatar, %{"name" => "photo", "type" => "image/jpeg"}),
                 build_client_entry(:avatar, %{"name" => "photo", "type" => "image/png"}),
                 build_client_entry(:avatar, %{"name" => "photo", "type" => "image/gif"}),
                 build_client_entry(:avatar, %{"name" => "photo", "type" => "image/webp"}),
                 build_client_entry(:avatar, %{"name" => "photo.pdf"}),
                 build_client_entry(:avatar, %{"name" => "photo.pdf", "type" => "application/pdf"}),
                 build_client_entry(:avatar, %{"name" => "photo.mp4", "type" => "audio/mpeg"})
               ])

      assert length(config.entries) == 7
    end
  end

  test "supports binary upload name" do
    assert LiveView.allow_upload(build_socket(), "avatar", accept: ~w(image/png .jpeg))
  end

  defp build_client_entry(name, attrs \\ %{}) do
    name = "#{name}_#{System.unique_integer([:positive, :monotonic])}"

    attrs
    |> Enum.into(%{
      "name" => name,
      "relative_path" => "./#{name}",
      "last_modified" => DateTime.utc_now() |> DateTime.to_unix(),
      "size" => 1024,
      "type" => "application/octet-stream"
    })
    |> Map.put_new_lazy("ref", &Phoenix.LiveView.Utils.random_id/0)
  end
end
