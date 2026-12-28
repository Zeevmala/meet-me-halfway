-- How people cycle: OSRM's own bicycle profile, plus the trunk roads that are town streets.
-- See walk.lua, which does the same for walking.

package.path = os.getenv('OSRM_PROFILES') .. '/?.lua;' .. package.path

local bicycle = require('bicycle')
local town_streets = require('town_streets')
local stock_process_way = bicycle.process_way

function bicycle.process_way(profile, way, result, relations)
  local trunk = town_streets.is_trunk(way)
  if trunk then
    -- The stock profile looks speeds up by tag, so this lets one road in at a time.
    local open = town_streets.has_town_limit(way)
    profile.bicycle_speeds[trunk] = open and profile.default_speed or nil
  end
  return stock_process_way(profile, way, result, relations)
end

return bicycle
