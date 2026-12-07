SELECT
  coalesce(to_char(validated_date.barcode_date, 'YYYY-MM-DD'),
    substring(to_jsonb(m)->>'day' from '^[0-9]{4}-[0-9]{2}-[0-9]{2}')) AS day,
  decoded.film_type,
  decoded.brand,
  decoded_grade.decode AS grade,
  captures.parts[3]::numeric AS width,
  CASE WHEN length(dimensions.thickness) <= 308
    THEN coalesce(nullif(dimensions.thickness, ''), '0')::numeric END AS thickness,
  CASE WHEN length(dimensions.length) <= 308
    THEN coalesce(nullif(dimensions.length, ''), '0')::numeric END AS length,
  m.barcode::text AS barcode,
  captures.parts[2] AS barcode_group,
  validated_date.barcode_date,
  m.id AS inventory_row_id,
  coalesce(nullif(to_jsonb(m)->>'rollid', ''), m.id::text) AS roll_id,
  m.inventory AS inventory,
  m.destination::text AS destination
FROM mainline AS m
CROSS JOIN LATERAL (
  SELECT regexp_match(trim(m.barcode::text),
    '^([A-Z0-9[:blank:]-]*[A-Z])([0-9]{8}|[0-9]{6})([0-9]{3,4})([(][0-9]+[)])([0-9]+)([A-Z][A-Z0-9./()+:[:blank:]-]*?)([0-9]{8,9})$', 'i') AS parts
  OFFSET 0
) AS captures
CROSS JOIN LATERAL (
  SELECT CASE
    WHEN captures.parts[2] ~ '^[0-9]{2}(0[1-9]|1[0-2])(0[1-9]|[12][0-9]|3[01])$'
    THEN make_date(2000 + left(captures.parts[2], 2)::int, substring(captures.parts[2], 3, 2)::int, 1)
       + (right(captures.parts[2], 2)::int - 1)
  END AS candidate
) AS parsed_date
CROSS JOIN LATERAL (
  SELECT CASE WHEN to_char(parsed_date.candidate, 'YYMMDD') = captures.parts[2]
    THEN parsed_date.candidate END AS barcode_date
) AS validated_date
CROSS JOIN LATERAL (
  SELECT ltrim(trim(both '()' from captures.parts[4]), '0') AS thickness,
    ltrim(captures.parts[5], '0') AS length
) AS dimensions
LEFT JOIN LATERAL (
  SELECT f.decode AS film_type, b.decode AS brand
  FROM (SELECT upper(regexp_replace(captures.parts[1], '[[:blank:]]+', ' ', 'g')) AS code) AS parsed
  CROSS JOIN LATERAL generate_series(1, length(parsed.code) - 1) AS split(pos)
  CROSS JOIN (VALUES (1), (2)) AS orientation(priority)
  JOIN decodebrand AS b ON upper(b.code) = CASE orientation.priority
    WHEN 1 THEN left(parsed.code, split.pos) ELSE substr(parsed.code, split.pos + 1) END
  JOIN decodefilmtype AS f ON upper(f.code) = CASE orientation.priority
    WHEN 1 THEN substr(parsed.code, split.pos + 1) ELSE left(parsed.code, split.pos) END
  ORDER BY split.pos, orientation.priority, b.decode, f.decode
  LIMIT 1
) AS decoded ON true
LEFT JOIN LATERAL (
  SELECT g.decode
  FROM decodegrade AS g
  WHERE upper(g.code) = upper(regexp_replace(captures.parts[6], '[[:blank:]]+', ' ', 'g'))
  ORDER BY g.decode NULLS LAST
  LIMIT 1
) AS decoded_grade ON true
