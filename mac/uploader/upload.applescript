-- Uploads one file to Subsplash through a server saved in Transmit.
-- Arguments: server name, full path of the file, file name.
on run argv
	set favName to item 1 of argv
	set localPath to item 2 of argv
	set fileName to item 3 of argv
	set listed to false
	with timeout of 43200 seconds
		tell application "Transmit"
			set favs to (favorites whose name is favName)
			if (count of favs) is 0 then error "No server named \"" & favName & "\" is saved in Transmit."
			set theDoc to make new document at end
			tell current tab of theDoc
				connect to (item 1 of favs)
				tell remote browser
					upload item at path localPath
					try
						set listed to ((count of (browser items whose name is fileName)) > 0)
					end try
				end tell
			end tell
			-- Close the window only when the file shows on the server, so a
			-- transfer that is still running is never cut short.
			if listed then
				try
					close theDoc
				end try
			end if
		end tell
	end timeout
	if listed then
		return "confirmed on the server"
	else
		return "sent; not listed on the server afterwards, Transmit window left open"
	end if
end run
