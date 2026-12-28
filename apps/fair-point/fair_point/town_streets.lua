-- Which trunk roads are streets. In Israel many main city streets are mapped as trunk roads,
-- and OSRM's own profiles for walking and cycling leave every trunk road out.

-- Roads between towns have a limit of 80 or more.
local TOWN_LIMIT_KMH = 70

local HAS_PAVEMENT = { yes = true, both = true, left = true, right = true }
local NO_PAVEMENT = { no = true, none = true }

local town_streets = {}

function town_streets.is_trunk(way)
  local highway = way:get_value_by_key('highway')
  return (highway == 'trunk' or highway == 'trunk_link') and highway or nil
end

function town_streets.has_town_limit(way)
  local limit = tonumber(way:get_value_by_key('maxspeed') or '')
  return limit ~= nil and limit <= TOWN_LIMIT_KMH
end

-- true or false when the map says whether there is a pavement, nil when it does not.
function town_streets.has_pavement(way)
  local answer = nil
  for _, key in ipairs({ 'sidewalk', 'sidewalk:both', 'sidewalk:left', 'sidewalk:right' }) do
    local value = way:get_value_by_key(key) or ''
    if HAS_PAVEMENT[value] then
      return true
    end
    if NO_PAVEMENT[value] then
      answer = false
    end
  end
  return answer
end

return town_streets
