// Test world of the extension's session tests. The tests find lines by their BP: marks, write commands
// to cmd.txt and read results from out.txt. hotreload_test.js changes hr_value() while the world runs.

/world
	maxx = 5
	maxy = 5
	maxz = 1

/world/New()
	..()
	spawn(1)
		cmd_loop()

/proc/out(name, value)
	text2file("[name]\t[value]\n", "out.txt")

/proc/hr_value()
	return "v1" // HR:value

/proc/dbg_inner(a)
	var/x = a * 2
	return x + 1

/proc/dbg_outer(n)
	var/total = 0
	total += dbg_inner(n) // BP:outer_call
	total += 100 // BP:outer_after
	return total

/proc/run_cmd(c)
	switch(c)
		if("outer")
			out("outer", dbg_outer(5))
		if("value")
			out("value", hr_value())
		if("maxx")
			out("maxx", world.maxx)
		if("sound")
			// res_sound() is in res.dm of the resource test only
			var/p = text2path("/proc/res_sound")
			if(p)
				call(p)()
		if("reboot")
			world.Reboot()
	out("done", c)

/proc/cmd_loop()
	while(TRUE)
		if(fexists("cmd.txt"))
			var/c = trimtext(file2text("cmd.txt"))
			fdel("cmd.txt")
			run_cmd(c)
		sleep(1)
