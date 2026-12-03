/*
 * The test's crash: a store through a null pointer from a C function called
 * by JavaScript, the way a driver bug would crash.
 */

#include "xsmc.h"

void xs_test_crash(xsMachine *the)
{
	volatile uint32_t *p = (volatile uint32_t *)(uintptr_t)xsmcToUnsigned(xsArg(0));
	*p = 0xdead;
}
