-- How people walk: OSRM's own foot profile, plus two kinds of way it leaves out.
--
-- The stock profile knows no cycleway and no trunk road unless a mapper added foot=yes. In
-- Israel most shared paths are mapped as cycleways and many main city streets as trunk roads,
-- so a walk had to go around them, now and then by hours. See "Walking" in
-- docs/designs/2026-12-26-fair-point-service.md.
--
-- Everything else is the stock file's. build_data.py says where that is.

package.path = os.getenv('OSRM_PROFILES') .. '/?.lua;' .. package.path

local foot = require('foot')
local stock_setup = foot.setup
local stock_process_way = foot.process_way

-- Roads between towns have a limit of 80 or more.
local TOWN_LIMIT_KMH = 70

local HAS_PAVEMENT = { yes = true, both = true, left = true, right = true }
local NO_PAVEMENT = { no = true, none = true }

function foot.setup()
  local profile = stock_setup()
  profile.speeds.highway.cycleway = profile.default_speed
  return profile
end

-- Whether a trunk road is a street one can walk along: it has a pavement, or nothing says it
-- has none and its limit is a town's.
local function is_street(way)
  local bare = false
  for _, key in ipairs({ 'sidewalk', 'sidewalk:both', 'sidewalk:left', 'sidewalk:right' }) do
    local value = way:get_value_by_key(key)
    if HAS_PAVEMENT[value or ''] then
      return true
    end
    bare = bare or NO_PAVEMENT[value or ''] or false
  end
  local limit = tonumber(way:get_value_by_key('maxspeed') or '')
  return not bare and limit ~= nil and limit <= TOWN_LIMIT_KMH
end

function foot.process_way(profile, way, result, relations)
  local highway = way:get_value_by_key('highway')
  if highway == 'trunk' or highway == 'trunk_link' then
    -- The stock profile looks speeds up by tag, so this lets one road in at a time.
    profile.speeds.highway[highway] = is_street(way) and profile.default_speed or nil
  end
  return stock_process_way(profile, way, result, relations)
end

return foot
