#import "ViewController.h"
#import <WebKit/WebKit.h>

@interface ViewController () <WKNavigationDelegate>
@property (strong, nonatomic) WKWebView *webView;
@property (strong, nonatomic) UILabel *statusLabel;
@property (nonatomic) NSInteger attempts;
@end

@implementation ViewController

static NSString *const kLocalURL = @"http://127.0.0.1:3000/";

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor colorWithRed:0.96 green:0.97 blue:0.97 alpha:1];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.allowsInlineMediaPlayback = YES;
    self.webView = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:config];
    self.webView.navigationDelegate = self;
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.webView.hidden = YES;
    [self.view addSubview:self.webView];

    self.statusLabel = [[UILabel alloc] initWithFrame:self.view.bounds];
    self.statusLabel.textAlignment = NSTextAlignmentCenter;
    self.statusLabel.numberOfLines = 0;
    self.statusLabel.text = @"بيبدأ التشغيل…";
    self.statusLabel.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [self.view addSubview:self.statusLabel];

    self.attempts = 0;
    [self connect];
}

// Node takes a moment to open the port; retry until the server answers.
- (void)connect {
    self.attempts += 1;
    NSURL *url = [NSURL URLWithString:kLocalURL];
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.timeoutInterval = 3;

    [[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger code = [(NSHTTPURLResponse *)response statusCode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (code >= 200 && code < 400) {
                self.statusLabel.hidden = YES;
                self.webView.hidden = NO;
                [self.webView loadRequest:request];
            } else if (self.attempts < 40) {
                self.statusLabel.text = [NSString stringWithFormat:@"بيبدأ التشغيل… (%ld)", (long)self.attempts];
                [self performSelector:@selector(connect) withObject:nil afterDelay:0.5];
            } else {
                self.statusLabel.text = error ? [NSString stringWithFormat:@"مقدرتش أوصل للسيرفر الداخلي:\n%@", error.localizedDescription] : @"السيرفر الداخلي مردّش.";
            }
        });
    }] resume];
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    self.webView.hidden = YES;
    self.statusLabel.hidden = NO;
    self.statusLabel.text = @"إعادة المحاولة…";
    self.attempts = 0;
    [self performSelector:@selector(connect) withObject:nil afterDelay:1];
}

@end
