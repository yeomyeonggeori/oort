#import <AppKit/AppKit.h>
#import <objc/runtime.h>

static NSString *const ProbePasteboardName = @"momo.paste-engine-test";
static IMP originalPasteboardWithName;

static NSPasteboard *probePasteboard(void) {
  return ((NSPasteboard *(*)(id, SEL, NSString *))originalPasteboardWithName)(
    [NSPasteboard class],
    @selector(pasteboardWithName:),
    ProbePasteboardName
  );
}

static NSPasteboard *replaceGeneral(id self, SEL command) {
  return probePasteboard();
}

static NSPasteboard *replaceNamed(id self, SEL command, NSString *name) {
  if ([name isEqualToString:NSPasteboardNameGeneral]) return probePasteboard();
  return ((NSPasteboard *(*)(id, SEL, NSString *))originalPasteboardWithName)(
    self,
    command,
    name
  );
}

__attribute__((constructor)) static void installPasteboardShim(void) {
  Class meta = object_getClass([NSPasteboard class]);
  Method named = class_getInstanceMethod(meta, @selector(pasteboardWithName:));
  originalPasteboardWithName = method_getImplementation(named);
  method_setImplementation(named, (IMP)replaceNamed);

  Method general = class_getInstanceMethod(meta, @selector(generalPasteboard));
  method_setImplementation(general, (IMP)replaceGeneral);
}
