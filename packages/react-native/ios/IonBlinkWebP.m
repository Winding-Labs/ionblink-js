#import "IonBlinkWebP.h"

#if __has_include(<webp/encode.h>)
#import <webp/encode.h>
#define IONBLINK_WEBP 1
#elif __has_include(<libwebp/encode.h>)
#import <libwebp/encode.h>
#define IONBLINK_WEBP 1
#endif

@implementation IonBlinkWebP

+ (BOOL)available {
#ifdef IONBLINK_WEBP
  return YES;
#else
  return NO;
#endif
}

+ (NSData *)encode:(CGImageRef)image quality:(float)quality {
#ifdef IONBLINK_WEBP
  size_t w = CGImageGetWidth(image);
  size_t h = CGImageGetHeight(image);
  if (w == 0 || h == 0) return nil;
  size_t stride = w * 4;
  uint8_t *rgba = calloc(h, stride);
  if (!rgba) return nil;
  CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
  // opaque pixels in RGBA order: libwebp sees no transparency and writes no alpha
  CGContextRef ctx = CGBitmapContextCreate(rgba, w, h, 8, stride, cs, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
  CGColorSpaceRelease(cs);
  if (!ctx) {
    free(rgba);
    return nil;
  }
  CGContextDrawImage(ctx, CGRectMake(0, 0, w, h), image);
  CGContextRelease(ctx);
  uint8_t *out = NULL;
  size_t n = WebPEncodeRGBA(rgba, (int)w, (int)h, (int)stride, MAX(1.0f, MIN(100.0f, quality * 100.0f)), &out);
  free(rgba);
  if (n == 0 || out == NULL) return nil;
  NSData *data = [NSData dataWithBytes:out length:n];
  WebPFree(out);
  return data;
#else
  return nil;
#endif
}

@end
