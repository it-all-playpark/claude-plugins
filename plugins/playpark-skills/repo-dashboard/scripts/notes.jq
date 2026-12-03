# notes.jq: notes.json（AS-IS / TO-BE の要約）を検証し、誤りを 1 行ずつ出す。誤りが無ければ何も出さない。
# 形: {headline: 1〜120 文字, as_is: 1〜6 項目, to_be: 1〜6 項目, next: 0〜5 項目}（各項目は 1〜200 文字の文字列）

def text_ok($max): type == "string" and length > 0 and length <= $max;
def items($key; $min; $max):
  .[$key] as $v
  | if ($v | type) != "array" then "\($key) は文字列の配列にしてください"
    elif ($v | length) < $min or ($v | length) > $max then "\($key) は \($min)〜\($max) 項目にしてください（いま \($v | length) 項目）"
    else ($v | to_entries[] | select(.value | text_ok(200) | not) | "\($key)[\(.key)] は 1〜200 文字の文字列にしてください")
    end;

if type != "object" then "notes.json は object にしてください"
else
  ((keys - ["headline", "as_is", "to_be", "next"])[] | "知らないキー: \(.)"),
  (if .headline | text_ok(120) then empty else "headline は 1〜120 文字の文字列にしてください" end),
  items("as_is"; 1; 6),
  items("to_be"; 1; 6),
  items("next"; 0; 5)
end
