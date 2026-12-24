Pod::Spec.new do |s|
  s.name           = 'MomoPasteNative'
  s.version        = '1.0.0'
  s.summary        = 'Composer-scoped iOS image paste wrapper for oort.'
  s.description    = 'An ExpoView wrapper that scopes RCTUITextView paste interception strictly to ' \
                     'its wrapped composer text view. Checks UIPasteboard.general.hasImages only ' \
                     'inside canPerformAction(_:withSender:) for paste:, and reads image bytes ' \
                     'synchronously inside user-initiated paste(_:) only.'
  s.author         = 'oort'
  s.homepage       = 'https://oor7.com'
  s.license        = { :type => 'Apache-2.0', :text => 'See LICENSE at the repository root.' }
  s.platforms      = { :ios => '16.4' }
  s.source         = { :git => '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'UIKit', 'UniformTypeIdentifiers'

  s.source_files = '**/*.{h,m,mm,swift}'
end
