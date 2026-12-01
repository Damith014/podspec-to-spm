import { DepMapEntry } from './model';

// Well-known public pods → their Swift package. Used only when a pod is not
// found in your workspace and not in the `podspecToSpm.dependencyMap` setting.
// Keys are pod names (or Pod/Subspec). Lookup is case-insensitive.
const GH = (repo: string) => `https://github.com/${repo}.git`;

export const KNOWN_PACKAGES: Record<string, DepMapEntry & { note?: string }> = {
  'Alamofire': { url: GH('Alamofire/Alamofire'), product: 'Alamofire', from: '5.0.0' },
  'SnapKit': { url: GH('SnapKit/SnapKit'), product: 'SnapKit', from: '5.0.0' },
  'Kingfisher': { url: GH('onevcat/Kingfisher'), product: 'Kingfisher', from: '7.0.0' },
  'SDWebImage': { url: GH('SDWebImage/SDWebImage'), product: 'SDWebImage', from: '5.0.0' },
  'SDWebImage/MapKit': { url: GH('SDWebImage/SDWebImage'), product: 'SDWebImageMapKit', from: '5.0.0' },
  'SDWebImageSwiftUI': { url: GH('SDWebImage/SDWebImageSwiftUI'), product: 'SDWebImageSwiftUI', from: '3.0.0' },
  'SwiftyJSON': { url: GH('SwiftyJSON/SwiftyJSON'), product: 'SwiftyJSON', from: '5.0.0' },
  'RxSwift': { url: GH('ReactiveX/RxSwift'), product: 'RxSwift', from: '6.0.0' },
  'RxCocoa': { url: GH('ReactiveX/RxSwift'), product: 'RxCocoa', from: '6.0.0' },
  'RxRelay': { url: GH('ReactiveX/RxSwift'), product: 'RxRelay', from: '6.0.0' },
  'RxBlocking': { url: GH('ReactiveX/RxSwift'), product: 'RxBlocking', from: '6.0.0' },
  'RxTest': { url: GH('ReactiveX/RxSwift'), product: 'RxTest', from: '6.0.0' },
  'RxDataSources': { url: GH('RxSwiftCommunity/RxDataSources'), product: 'RxDataSources', from: '5.0.0' },
  'ReactiveSwift': { url: GH('ReactiveCocoa/ReactiveSwift'), product: 'ReactiveSwift', from: '6.0.0' },
  'Moya': { url: GH('Moya/Moya'), product: 'Moya', from: '15.0.0' },
  'Moya/Core': { url: GH('Moya/Moya'), product: 'Moya', from: '15.0.0' },
  'Moya/Combine': { url: GH('Moya/Moya'), product: 'CombineMoya', from: '15.0.0' },
  'Moya/RxSwift': { url: GH('Moya/Moya'), product: 'RxMoya', from: '15.0.0' },
  'Moya/ReactiveSwift': { url: GH('Moya/Moya'), product: 'ReactiveMoya', from: '15.0.0' },
  'lottie-ios': { url: GH('airbnb/lottie-spm'), product: 'Lottie', package: 'lottie-spm', from: '4.0.0' },
  'KeychainAccess': { url: GH('kishikawakatsumi/KeychainAccess'), product: 'KeychainAccess', from: '4.0.0' },
  'Realm': { url: GH('realm/realm-swift'), product: 'Realm', from: '10.0.0' },
  'RealmSwift': { url: GH('realm/realm-swift'), product: 'RealmSwift', from: '10.0.0' },
  'PromiseKit': { url: GH('mxcl/PromiseKit'), product: 'PromiseKit', from: '6.0.0' },
  'DGCharts': { url: GH('ChartsOrg/Charts'), product: 'DGCharts', package: 'Charts', from: '5.0.0' },
  'IQKeyboardManagerSwift': { url: GH('hackiftekhar/IQKeyboardManager'), product: 'IQKeyboardManagerSwift', package: 'IQKeyboardManager', from: '7.0.0' },
  'CryptoSwift': { url: GH('krzyzanowskim/CryptoSwift'), product: 'CryptoSwift', from: '1.0.0' },
  'Starscream': { url: GH('daltoniam/Starscream'), product: 'Starscream', from: '4.0.0' },
  'ObjectMapper': { url: GH('tristanhimmelman/ObjectMapper'), product: 'ObjectMapper', from: '4.0.0' },
  'ReachabilitySwift': { url: GH('ashleymills/Reachability.swift'), product: 'Reachability', package: 'Reachability.swift', from: '5.0.0' },
  'SVProgressHUD': { url: GH('SVProgressHUD/SVProgressHUD'), product: 'SVProgressHUD', from: '2.0.0' },
  'MBProgressHUD': { url: GH('jdg/MBProgressHUD'), product: 'MBProgressHUD', from: '1.2.0' },
  'FMDB': { url: GH('ccgus/fmdb'), product: 'FMDB', package: 'fmdb', from: '2.7.0' },
  'GRDB.swift': { url: GH('groue/GRDB.swift'), product: 'GRDB', package: 'GRDB.swift', from: '6.0.0' },
  'SwiftProtobuf': { url: GH('apple/swift-protobuf'), product: 'SwiftProtobuf', package: 'swift-protobuf', from: '1.0.0' },
  'Nuke': { url: GH('kean/Nuke'), product: 'Nuke', from: '12.0.0' },
  'CocoaLumberjack': { url: GH('CocoaLumberjack/CocoaLumberjack'), product: 'CocoaLumberjack', from: '3.0.0' },
  'CocoaLumberjack/Swift': { url: GH('CocoaLumberjack/CocoaLumberjack'), product: 'CocoaLumberjackSwift', from: '3.0.0' },
  'Sentry': { url: GH('getsentry/sentry-cocoa'), product: 'Sentry', package: 'sentry-cocoa', from: '8.0.0' },
  'GoogleSignIn': { url: GH('google/GoogleSignIn-iOS'), product: 'GoogleSignIn', package: 'GoogleSignIn-iOS', from: '7.0.0' },
  'Google-Mobile-Ads-SDK': { url: GH('googleads/swift-package-manager-google-mobile-ads'), product: 'GoogleMobileAds', package: 'swift-package-manager-google-mobile-ads', from: '11.0.0' },
  'Quick': { url: GH('Quick/Quick'), product: 'Quick', from: '7.0.0' },
  'Nimble': { url: GH('Quick/Nimble'), product: 'Nimble', from: '13.0.0' },
  'SwiftyBeaver': { url: GH('SwiftyBeaver/SwiftyBeaver'), product: 'SwiftyBeaver', from: '2.0.0' },
  'Then': { url: GH('devxoul/Then'), product: 'Then', from: '3.0.0' },
  'AFNetworking': { url: GH('AFNetworking/AFNetworking'), product: 'AFNetworking', from: '4.0.0' },
  'Mixpanel-swift': { url: GH('mixpanel/mixpanel-swift'), product: 'Mixpanel', package: 'mixpanel-swift', from: '4.0.0' },
  'SwiftDate': { url: GH('malcommac/SwiftDate'), product: 'SwiftDate', from: '7.0.0' },
  'PhoneNumberKit': { url: GH('marmelroy/PhoneNumberKit'), product: 'PhoneNumberKit', from: '3.0.0' },
  'Swinject': { url: GH('Swinject/Swinject'), product: 'Swinject', from: '2.8.0' },
  'SwiftSoup': { url: GH('scinfu/SwiftSoup'), product: 'SwiftSoup', from: '2.0.0' },
  'ZIPFoundation': { url: GH('weichsel/ZIPFoundation'), product: 'ZIPFoundation', from: '0.9.0' },
  'SSZipArchive': { url: GH('ZipArchive/ZipArchive'), product: 'ZipArchive', package: 'ZipArchive', from: '2.0.0' },
  'SkeletonView': { url: GH('Juanpe/SkeletonView'), product: 'SkeletonView', from: '1.0.0' },
  'Toast-Swift': { url: GH('scalessec/Toast-Swift'), product: 'Toast', package: 'Toast-Swift', from: '5.0.0' },
  'TOCropViewController': { url: GH('TimOliver/TOCropViewController'), product: 'TOCropViewController', from: '2.0.0' },
  'CropViewController': { url: GH('TimOliver/TOCropViewController'), product: 'CropViewController', package: 'TOCropViewController', from: '2.0.0' },
  // Firebase: Firebase/<X> or Firebase<X> → product Firebase<X>
  'FirebaseCore': { url: GH('firebase/firebase-ios-sdk'), product: 'FirebaseCore', package: 'firebase-ios-sdk', from: '10.0.0', note: 'Firebase has no "Core" product to add by hand in most setups; usually FirebaseAnalytics (or another Firebase product) is enough.' },
};

const FIREBASE_URL = GH('firebase/firebase-ios-sdk');

export function lookupKnown(podName: string): (DepMapEntry & { note?: string }) | undefined {
  const exact = Object.keys(KNOWN_PACKAGES).find(k => k.toLowerCase() === podName.toLowerCase());
  if (exact) return KNOWN_PACKAGES[exact];
  const m = /^Firebase\/?([A-Za-z]+)$/.exec(podName);
  if (m) {
    const sub = m[1] === 'Core' ? 'Core' : m[1];
    return { url: FIREBASE_URL, product: `Firebase${sub}`, package: 'firebase-ios-sdk', from: '10.0.0', note: sub === 'Core' ? KNOWN_PACKAGES.FirebaseCore.note : undefined };
  }
  // Pod/Subspec → fall back to the pod's main package
  const base = podName.split('/')[0];
  if (base !== podName) {
    const b = lookupKnown(base);
    if (b) return { ...b, note: `Mapped subspec "${podName}" to the main product "${b.product}". Check the package's product list.` };
  }
  return undefined;
}
