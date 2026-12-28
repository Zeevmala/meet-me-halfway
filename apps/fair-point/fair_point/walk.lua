-- How people walk: OSRM's own foot profile, plus two kinds of way it leaves out.
--
-- The stock profile knows no cycleway and no trunk road unless a mapper added foot=yes. In
-- Israel most shared paths are mapped as cycleways and many main city streets as trunk roads,
-- so a walk had to go around them, now and then by hours. See "Walking and cycling" in
-- docs/designs/2026-12-26-fair-point-service.md.
--
-- Everything else is the stock file's. build_data.py says where that is.

package.path = os.getenv('OSRM_PROFILES') .. '/?.lua;' .. package.path

local foot = require('foot')
local town_streets = require('town_streets')
local stock_setup = foot.setup
local stock_process_way = foot.process_way

function foot.setup()
  local profile = stock_setup()
  profile.speeds.highway.cycleway = profile.default_speed
  return profile
end

function foot.process_way(profile, way, result, relations)
  local trunk = town_streets.is_trunk(way)
  if trunk then
    local pavement = town_streets.has_pavement(way)
    local walkable = pavement or (pavement == nil and town_streets.has_town_limit(way))
    -- The stock profile looks speeds up by tag, so this lets one road in at a time.
    profile.speeds.highway[trunk] = walkable and profile.default_speed or nil
  end
  return stock_process_way(profile, way, result, relations)
end

return foot
