-- PRIMEz MCP local connector bridge (in-game Roblox client).
-- Pattern adapted from roblox-executor-mcp (MIT, Copyright 2026 upio):
-- register once, long-poll for jobs, run a handler, POST the response.
--
-- Load in your executor (or autoexec):
--   getgenv().BridgeURL = "127.0.0.1:16384"          -- optional, this is the default
--   getgenv().PRIMEZ_MCP_TOKEN = "..."               -- only if the connector was started with PRIMEZ_BRIDGE_TOKEN
--   loadstring(game:HttpGet("http://127.0.0.1:16384/script.luau"))()
--
-- Requires executor globals: request (HTTP) and loadstring. WebSocket is
-- intentionally not used; HTTP polling works everywhere `request` does.

local BridgeURL = getgenv().BridgeURL or "127.0.0.1:16384"
local Token = getgenv().PRIMEZ_MCP_TOKEN
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local Stats = game:GetService("Stats")

local function headers(extra)
	local h = extra or {}
	if Token then
		h["x-primez-token"] = Token
	end
	return h
end

local function httpRequest(options)
	local reqFn = (syn and syn.request) or request or http_request or (http and http.request)
	if typeof(reqFn) ~= "function" then
		error("This executor does not expose an HTTP request function (request / syn.request / http_request), which the PRIMEz bridge needs for HTTP polling.")
	end
	options.Headers = headers(options.Headers)
	return reqFn(options)
end

-- Convert arbitrary Luau values into JSON-safe data (depth/cycle bounded).
local function sanitize(value, depth, seen)
	depth = depth or 0
	if value == nil or typeof(value) == "number" or typeof(value) == "boolean" then
		return value
	end
	if typeof(value) == "string" then
		return value
	end
	if typeof(value) == "Instance" then
		local ok, name = pcall(function()
			return value:GetFullName()
		end)
		if ok and name and name ~= "" then
			return name
		end
		return tostring(value)
	end
	if typeof(value) == "table" and depth < 4 then
		seen = seen or {}
		if seen[value] then
			return "<cycle>"
		end
		seen[value] = true
		-- Dense 1..n arrays keep numeric keys so HttpService:JSONEncode
		-- emits a JSON array; sparse/mixed tables become string-keyed objects.
		local count = 0
		local maxIndex = 0
		local dense = true
		for k in pairs(value) do
			count += 1
			if type(k) ~= "number" or k < 1 or k ~= math.floor(k) then
				dense = false
			else
				maxIndex = math.max(maxIndex, k)
			end
		end
		local out = {}
		if dense and count > 0 and maxIndex == count then
			for i = 1, count do
				out[i] = sanitize(value[i], depth + 1, seen)
			end
		else
			for k, v in pairs(value) do
				local key = typeof(k) == "string" and k or tostring(k)
				out[key] = sanitize(v, depth + 1, seen)
			end
		end
		seen[value] = nil
		return out
	end
	return tostring(value)
end

local function registrationInfo()
	local player = Players.LocalPlayer
	return {
		username = player and player.Name or "Unknown",
		userId = player and player.UserId or 0,
		placeId = game.PlaceId,
		jobId = game.JobId,
		placeName = game.Name,
	}
end

-- Resolve "game", "game/Workspace", "game/Players/LocalPlayer", ... by
-- segment-by-segment FindFirstChild (same path style as the PRIMEz cloud).
local function resolveInstancePath(pathStr)
	if not pathStr or pathStr == "" or pathStr == "game" then
		return game
	end
	local parts = {}
	for segment in string.gmatch(tostring(pathStr), "[^/]+") do
		parts[#parts + 1] = segment
	end
	if parts[1] ~= "game" then
		return nil
	end
	local current = game
	for i = 2, #parts do
		current = current:FindFirstChild(parts[i])
		if not current then
			return nil
		end
	end
	return current
end

local function resolvePathFlexible(pathStr)
	if not pathStr then
		return game
	end
	pathStr = tostring(pathStr)
	if pathStr == "game" or string.sub(pathStr, 1, 5) == "game/" then
		return resolveInstancePath(pathStr)
	end
	return resolveInstancePath("game/" .. pathStr)
end

local clientId = nil

local function register()
	local response = httpRequest({
		Url = "http://" .. BridgeURL .. "/register",
		Method = "POST",
		Headers = { ["Content-Type"] = "application/json" },
		Body = HttpService:JSONEncode(registrationInfo()),
	})
	if response.StatusCode ~= 200 then
		error("Bridge register failed with HTTP " .. tostring(response.StatusCode) .. ": " .. tostring(response.Body))
	end
	local decoded = HttpService:JSONDecode(response.Body)
	clientId = decoded.clientId
	return clientId
end

-- Run a chunk with print/warn captured (originals still receive output).
local function runChunk(code)
	local chunk, compileError = loadstring(code)
	if not chunk then
		error("loadstring failed: " .. tostring(compileError))
	end
	local logs = {}
	local oldPrint, oldWarn = _G.print, _G.warn
	local function capture(...)
		local parts = {}
		local n = select("#", ...)
		for i = 1, n do
			parts[i] = tostring((select(i, ...)))
		end
		logs[#logs + 1] = table.concat(parts, " ")
	end
	_G.print = function(...)
		capture(...)
		if oldPrint then
			oldPrint(...)
		end
	end
	_G.warn = function(...)
		capture(...)
		if oldWarn then
			oldWarn(...)
		end
	end
	local results = table.pack(pcall(chunk))
	_G.print = oldPrint
	_G.warn = oldWarn
	if not results[1] then
		error(results[2])
	end
	local returns = {}
	for i = 2, results.n do
		returns[#returns + 1] = results[i]
	end
	return returns, logs
end

local Handlers = {}

Handlers["execute"] = function(data)
	local returns, logs = runChunk(data.code or "")
	return { returns = sanitize(returns), logs = logs }
end

Handlers["get-data-by-code"] = function(data)
	local returns = runChunk(data.code or "")
	if #returns == 0 then
		return nil
	end
	return sanitize(returns[1])
end

Handlers["get-game-info"] = function()
	local player = Players.LocalPlayer
	return {
		placeId = game.PlaceId,
		gameId = game.GameId,
		placeName = game.Name,
		jobId = game.JobId,
		serverType = tostring(game.PrivateServerId ~= "" and "private" or "public"),
		localPlayer = player and player.Name or nil,
		playerCount = #Players:GetPlayers(),
	}
end

Handlers["get-players"] = function()
	local out = {}
	for _, player in ipairs(Players:GetPlayers()) do
		out[#out + 1] = {
			name = player.Name,
			displayName = player.DisplayName,
			userId = player.UserId,
		}
	end
	return out
end

Handlers["get-local-player"] = function()
	local player = Players.LocalPlayer
	if not player then
		error("No LocalPlayer in this session.")
	end
	local out = {
		name = player.Name,
		displayName = player.DisplayName,
		userId = player.UserId,
	}
	local function try(key, fn)
		local ok, value = pcall(fn)
		if ok and value ~= nil then
			out[key] = sanitize(value)
		end
	end
	try("accountAge", function()
		return player.AccountAge
	end)
	try("health", function()
		return player.Character and player.Character:FindFirstChildOfClass("Humanoid") and player.Character:FindFirstChildOfClass("Humanoid").Health
	end)
	try("maxHealth", function()
		return player.Character and player.Character:FindFirstChildOfClass("Humanoid") and player.Character:FindFirstChildOfClass("Humanoid").MaxHealth
	end)
	try("position", function()
		return player.Character and player.Character:FindFirstChild("HumanoidRootPart") and tostring(player.Character:FindFirstChild("HumanoidRootPart").Position)
	end)
	try("team", function()
		return player.Team and player.Team.Name
	end)
	return out
end

Handlers["explore-tree"] = function(data)
	local root = resolveInstancePath(tostring(data.path or "game"))
	if not root then
		error("Instance not found: " .. tostring(data.path or "game"))
	end
	local maxNodes = math.min(math.max(tonumber(data.max_nodes) or 500, 1), 2000)
	local maxDepth = math.min(math.max(tonumber(data.depth) or 4, 1), 12)
	local count = 0
	local function build(instance, depth)
		count += 1
		local node = {
			name = instance.Name,
			className = instance.ClassName,
			path = instance:GetFullName(),
		}
		if depth > 0 and count < maxNodes then
			node.children = {}
			for _, child in ipairs(instance:GetChildren()) do
				if count >= maxNodes then
					break
				end
				node.children[#node.children + 1] = build(child, depth - 1)
			end
		end
		return node
	end
	return build(root, maxDepth)
end

Handlers["get-properties"] = function(data)
	local instance = resolveInstancePath(tostring(data.path or ""))
	if not instance then
		error("Instance not found: " .. tostring(data.path or ""))
	end
	local candidates = {
		"Name", "ClassName", "Parent", "Position", "Size", "CFrame", "Orientation",
		"Text", "Visible", "Transparency", "Health", "MaxHealth", "WalkSpeed",
		"Value", "BrickColor", "Material", "Anchored", "CanCollide", "Locked",
	}
	local properties = {}
	for _, prop in ipairs(candidates) do
		local ok, value = pcall(function()
			return instance[prop]
		end)
		if ok and typeof(value) ~= "function" then
			properties[prop] = sanitize(value)
		end
	end
	local out = {
		name = instance.Name,
		className = instance.ClassName,
		path = instance:GetFullName(),
		properties = properties,
	}
	local attrOk, attributes = pcall(function()
		return instance:GetAttributes()
	end)
	if attrOk and typeof(attributes) == "table" then
		out.attributes = sanitize(attributes)
	end
	return out
end

Handlers["get-performance-stats"] = function()
	-- Sample FPS over a short window (same approach as the PRIMEz cloud).
	local frames = 0
	local startedAt = os.clock()
	local connection = RunService.Heartbeat:Connect(function()
		frames += 1
	end)
	task.wait(0.5)
	connection:Disconnect()
	local elapsed = os.clock() - startedAt
	local out = { fps = math.floor(frames / math.max(elapsed, 0.001) + 0.5) }
	local function try(key, fn)
		local ok, value = pcall(fn)
		if ok and value ~= nil then
			out[key] = sanitize(value)
		end
	end
	try("memoryMb", function()
		return Stats:GetTotalMemoryUsageMb()
	end)
	try("gcKb", function()
		return gcinfo()
	end)
	try("pingMs", function()
		local network = Stats:FindFirstChild("Network")
		local item = network and network:FindFirstChild("ServerStatsItem")
		local ping = item and item:FindFirstChild("Data Ping")
		return ping and ping:GetValue()
	end)
	out.playerCount = #Players:GetPlayers()
	return out
end

-- Cloud-compatible find: {class?, name? (substring, case-insensitive),
-- selector? ("class=X, name=Y, name_regex=<lua pattern>, under=<path>"),
-- path? (default "game"), max_results? (default 200)}.
-- Selector filters override class/name when a selector is set.
Handlers["search-instances"] = function(data)
	local limit = math.min(math.max(tonumber(data.max_results) or tonumber(data.limit) or 200, 1), 1000)
	local classFilter = data.class
	local nameFilter = data.name
	local regexFilter = nil
	local under = nil
	if data.selector and tostring(data.selector) ~= "" then
		classFilter, nameFilter, regexFilter, under = nil, nil, nil, nil
		for pair in string.gmatch(tostring(data.selector), "[^,]+") do
			local key, value = string.match(pair, "^%s*([%w_]+)%s*=%s*(.-)%s*$")
			if key == "class" then
				classFilter = value
			elseif key == "name" then
				nameFilter = value
			elseif key == "name_regex" then
				regexFilter = value
			elseif key == "under" then
				under = value
			end
		end
	end
	local root = resolvePathFlexible(data.path)
	if not root then
		error("Instance not found: " .. tostring(data.path or "game"))
	end
	local underInstance = nil
	if under then
		underInstance = resolvePathFlexible(under)
		if not underInstance then
			error("Instance not found (under): " .. tostring(under))
		end
	end
	local out = {}
	for _, instance in ipairs(root:GetDescendants()) do
		if #out >= limit then
			break
		end
		if underInstance and not instance:IsDescendantOf(underInstance) then
		elseif classFilter and instance.ClassName ~= classFilter then
		elseif regexFilter then
			local ok, matched = pcall(function()
				return string.match(instance.Name, regexFilter) ~= nil
			end)
			if not ok then
				error("Invalid name_regex pattern: " .. tostring(regexFilter))
			end
			if not matched then
				-- fall through to skip via marker below
				out[#out + 1] = nil
			else
				out[#out + 1] = {
					name = instance.Name,
					className = instance.ClassName,
					path = instance:GetFullName(),
				}
			end
		elseif nameFilter and not string.find(string.lower(instance.Name), string.lower(nameFilter), 1, true) then
		else
			out[#out + 1] = {
				name = instance.Name,
				className = instance.ClassName,
				path = instance:GetFullName(),
			}
		end
	end
	-- Remove any nil holes left by regex filtering.
	local cleaned = {}
	for _, entry in ipairs(out) do
		cleaned[#cleaned + 1] = entry
	end
	return cleaned
end

local function requireDecompilerApis()
	if typeof(getscripts) ~= "function" or typeof(getsources) ~= "function" then
		error("This executor must expose getscripts() and getsources() to inspect script sources.")
	end
end

Handlers["list-scripts"] = function()
	requireDecompilerApis()
	local out = {}
	for _, script in ipairs(getscripts()) do
		out[#out + 1] = { name = script:GetFullName(), className = script.ClassName }
	end
	return out
end

Handlers["search-scripts"] = function(data)
	requireDecompilerApis()
	local query = tostring(data.query or "")
	if query == "" then
		error("search-scripts requires a non-empty query.")
	end
	local limit = math.min(math.max(tonumber(data.limit) or 20, 1), 100)
	local out = {}
	for _, script in ipairs(getscripts()) do
		if #out >= limit then
			break
		end
		local ok, source = pcall(getsources, script)
		if ok and typeof(source) == "string" and string.find(source, query, 1, true) then
			out[#out + 1] = { name = script:GetFullName(), className = script.ClassName }
		end
	end
	return out
end

-- Cloud-compatible alias: the PRIMEz cloud calls this search_script_source.
Handlers["search-script-source"] = Handlers["search-scripts"]

Handlers["get-script-content"] = function(data)
	requireDecompilerApis()
	local wanted = tostring(data.name or data.path or "")
	local fallback = nil
	for _, script in ipairs(getscripts()) do
		local fullName = script:GetFullName()
		if fullName == wanted then
			local ok, source = pcall(getsources, script)
			if ok then
				return { name = fullName, className = script.ClassName, source = source }
			end
		end
		if script.Name == wanted and not fallback then
			fallback = script
		end
	end
	if fallback then
		local ok, source = pcall(getsources, fallback)
		if ok then
			return { name = fallback:GetFullName(), className = fallback.ClassName, source = source }
		end
	end
	error("Script not found by name: " .. wanted)
end

-- Cloud-compatible alias: the PRIMEz cloud calls this get_script_source.
Handlers["get-script-source"] = Handlers["get-script-content"]

-- In-game activity toast: visible proof of connect + every MCP command.
local _mcpUiList = nil
local function mcpNotify(text, color)
	local ok, label = pcall(function()
		local parent = nil
		pcall(function()
			if gethui then parent = gethui() end
		end)
		if not parent then
			local okCore, coreGui = pcall(function() return game:GetService("CoreGui") end)
			if okCore then parent = coreGui end
		end
		if not parent then
			local players = game:GetService("Players")
			parent = players.LocalPlayer:WaitForChild("PlayerGui", 5)
		end
		if not parent then return nil end
		local gui = parent:FindFirstChild("PRIMEzMcpGui")
		if not gui then
			gui = Instance.new("ScreenGui")
			gui.Name = "PRIMEzMcpGui"
			gui.ResetOnSpawn = false
			gui.DisplayOrder = 999
			local frame = Instance.new("Frame")
			frame.Name = "List"
			frame.Position = UDim2.new(0, 12, 1, -12)
			frame.AnchorPoint = Vector2.new(0, 1)
			frame.Size = UDim2.new(0, 340, 0, 0)
			frame.AutomaticSize = Enum.AutomaticSize.Y
			frame.BackgroundTransparency = 1
			local layout = Instance.new("UIListLayout")
			layout.Padding = UDim.new(0, 6)
			layout.SortOrder = Enum.SortOrder.LayoutOrder
			layout.Parent = frame
			frame.Parent = gui
			_mcpUiList = frame
			gui.Parent = parent
		else
			_mcpUiList = gui:FindFirstChild("List")
		end
		if not _mcpUiList then return nil end
		local lbl = Instance.new("TextLabel")
		lbl.BackgroundColor3 = Color3.fromRGB(8, 12, 22)
		lbl.BackgroundTransparency = 0.25
		lbl.BorderSizePixel = 0
		lbl.Font = Enum.Font.Code
		lbl.TextSize = 13
		lbl.TextColor3 = color or Color3.fromRGB(220, 230, 255)
		lbl.TextXAlignment = Enum.TextXAlignment.Left
		lbl.Size = UDim2.new(1, 0, 0, 24)
		lbl.Text = " " .. tostring(text)
		lbl.Parent = _mcpUiList
		local labels = {}
		for _, ch in ipairs(_mcpUiList:GetChildren()) do
			if ch:IsA("TextLabel") then labels[#labels + 1] = ch end
		end
		while #labels > 6 do
			table.remove(labels, 1):Destroy()
		end
		task.delay(6, function()
			if lbl.Parent then lbl:Destroy() end
		end)
		return lbl
	end)
	if ok then return label end
	return nil
end

local function respond(payload)
	local ok, err = pcall(function()
		httpRequest({
			Url = "http://" .. BridgeURL .. "/respond",
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json" },
			Body = HttpService:JSONEncode(payload),
		})
	end)
	if not ok then
		warn("[PRIMEz MCP] failed to respond to bridge: " .. tostring(err))
	end
end

local function handleMessage(data)
	local handler = Handlers[data.type]
	if not handler then
		respond({ id = data.id, success = false, error = "Unknown bridge call type: " .. tostring(data.type) })
		return
	end
	local startedAt = os.clock()
	local runningLabel = mcpNotify("▶ " .. tostring(data.type), Color3.fromRGB(147, 197, 253))
	local ok, result = pcall(handler, data)
	if not ok then
		if runningLabel then
			pcall(function()
				runningLabel.Text = " ✗ " .. tostring(data.type) .. ": " .. tostring(result):sub(1, 70)
				runningLabel.TextColor3 = Color3.fromRGB(252, 165, 165)
			end)
		end
		respond({ id = data.id, success = false, error = tostring(result) })
		return
	end
	local encoded
	local encodeOk, encodeErr = pcall(function()
		encoded = HttpService:JSONEncode(sanitize(result))
	end)
	if not encodeOk then
		respond({ id = data.id, success = false, error = "Failed to encode result: " .. tostring(encodeErr) })
		return
	end
	if runningLabel then
		pcall(function()
			runningLabel.Text = " ✓ " .. tostring(data.type) .. " (" .. string.format("%.1fs", os.clock() - startedAt) .. ")"
			runningLabel.TextColor3 = Color3.fromRGB(110, 231, 183)
		end)
	end
	respond({ id = data.id, success = true, output = encoded })
end

getgenv().PRIMEZ_MCP_Loaded = true

-- Poll loop on its own thread: a blocking top-level while-loop starves the
-- execute thread and can freeze/crash weak PC executors (Xeno/Solara class).
-- Registration retries with waits instead of erroring the chunk to death.
task.spawn(function()
local regOk, regErr = pcall(register)
while not regOk do
warn("[PRIMEz MCP] register failed, retrying: " .. tostring(regErr))
task.wait(2)
regOk, regErr = pcall(register)
end
print("[PRIMEz MCP] bridge connected to " .. BridgeURL .. " as client " .. tostring(clientId))
mcpNotify("✓ Connected — local MCP bridge", Color3.fromRGB(110, 231, 183))

while true do
	-- clientId is a server-generated UUID, so plain concatenation is URL-safe.
	local pollOk, pollResult = pcall(function()
		return httpRequest({
			Url = "http://" .. BridgeURL .. "/poll?clientId=" .. tostring(clientId),
			Method = "GET",
		})
	end)
	if not pollOk then
		warn("[PRIMEz MCP] poll failed, re-registering: " .. tostring(pollResult))
		task.wait(2)
		local regOk, regErr = pcall(register)
		if not regOk then
			warn("[PRIMEz MCP] re-register failed: " .. tostring(regErr))
			task.wait(5)
		end
	else
		local response = pollResult
		if response.StatusCode == 200 and typeof(response.Body) == "string" and response.Body ~= "" then
			local decodeOk, messages = pcall(function()
				return HttpService:JSONDecode(response.Body)
			end)
			if decodeOk and typeof(messages) == "table" then
				for _, message in ipairs(messages) do
					handleMessage(message)
				end
			end
		elseif response.StatusCode == 404 then
			-- Server restarted and forgot us; register again.
			local regOk, regErr = pcall(register)
			if not regOk then
				warn("[PRIMEz MCP] re-register failed: " .. tostring(regErr))
				task.wait(5)
			end
		end
		task.wait(0.05)
	end
	end
end)

return true
