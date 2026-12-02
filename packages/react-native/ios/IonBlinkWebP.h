// WebP for iOS frames: ImageIO decodes WebP but can't encode it, so frames go through libwebp's simple encoder (the
// libwebp pod, which apps with expo-image already carry through SDWebImageWebPCoder). Without it, JPEG.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

NS_ASSUME_NONNULL_BEGIN

@interface IonBlinkWebP : NSObject
/// Whether libwebp is linked.
+ (BOOL)available;
/// Lossy WebP of an opaque image at quality 0..1, or nil (no libwebp, or the encoder failed).
+ (nullable NSData *)encode:(CGImageRef)image quality:(float)quality;
@end

NS_ASSUME_NONNULL_END
