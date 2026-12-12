defmodule Phoenix.LiveView.TagEngine.ParserTest do
  use ExUnit.Case, async: true

  alias Phoenix.LiveView.TagEngine.Parser

  defp parse(source) do
    Parser.parse!(source,
      file: __ENV__.file,
      caller: __ENV__,
      source: source,
      tag_handler: Phoenix.LiveView.HTMLEngine,
      trim_eex: false
    )
  end

  test "strips Unicode whitespace at template edges when compiling" do
    assert parse("\u00A0<p>x</p>\u00A0").nodes == parse(" <p>x</p> ").nodes
  end

  test "includes the source snippet only once for malformed EEx" do
    error = assert_raise Phoenix.LiveView.TagEngine.Tokenizer.ParseError, fn -> parse("<%") end
    assert length(:binary.matches(error.description, "1 | <%")) == 1
  end

  test "reports an unclosed block and interrupted comment at their opening positions" do
    for source <- ["\n  <%if true do%>", "\n  <!--<%\n%>d"] do
      error =
        assert_raise Phoenix.LiveView.TagEngine.Tokenizer.ParseError, fn -> parse(source) end

      assert {error.line, error.column} == {2, 3}
    end
  end

  test "tracks columns after a closing style tag" do
    assert %Parser{nodes: [_, {:block, _, "p", _, _, %{column: 16}, _}]} =
             parse("<style></style><p></p>")
  end

  describe "eex blocks" do
    test "rejects a closing tag across an EEx block with or without middle clauses" do
      for tag <- ["div", "script", "style"], middle <- ["", "<% else %>"] do
        error =
          assert_raise Phoenix.LiveView.TagEngine.Tokenizer.ParseError, fn ->
            parse("<#{tag}>\n  <%= if true do %>#{middle}\n</#{tag}>")
          end

        assert {error.line, error.column} == {3, 1}

        assert error.description =~
                 "unexpected closing tag </#{tag}> inside EEx block opened at line 2"
      end
    end

    test "merges split clause middle expressions" do
      source =
        "<%= with {:ok, x} <- @res do %>\n  {x}\n<% else %>\n  <% _ -> %>\n    bad\n<% end %>"

      assert %Parser{
               nodes: [
                 {:eex_block, " with {:ok, x} <- @res do ",
                  [
                    {[
                       {:text, "\n  ", %{}},
                       {:body_expr, "x", %{line: 2, column: 3}},
                       {:text, "\n", %{}}
                     ], " else \n   _ -> ", %{line: 3, opt: [], column: 1}},
                    {[{:text, "\n    bad\n", %{}}], " end ", %{line: 6, opt: [], column: 1}}
                  ], %{line: 1, opt: ~c"=", column: 1}}
               ]
             } = parse(source)
    end

    test "keeps whitespace after stab clauses as body content" do
      source = "<%= case @x do %>\n  <% :foo -> %>\n  <% :bar -> %>\n<% end %>"

      assert %Parser{
               nodes: [
                 {:eex_block, " case @x do ",
                  [
                    {[{:text, "\n  ", %{}}], " :foo -> ", %{line: 2, opt: [], column: 3}},
                    {[{:text, "\n  ", %{}}], " :bar -> ", %{line: 3, opt: [], column: 3}},
                    {[{:text, "\n", %{}}], " end ", %{line: 4, opt: [], column: 1}}
                  ], %{line: 1, opt: ~c"=", column: 1}}
               ]
             } = parse(source)
    end
  end
end
